// A small, long-lived IRC client for the helper nick: keepalive, reconnect with back-off,
// fallback nick and nick recovery, optional NickServ login, a flood-safe send queue, and events
// for everything OpenClaw doesn't show plugins (joins, parts, quits, nick changes, kicks, topic,
// names, modes, private messages and notices to the helper).
import { lineParts } from "./split.js";
import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";

const clean = (s) => String(s ?? "").replace(/[\r\n\u0000]+/g, " ").trim();
const low = (s) => String(s ?? "").toLowerCase();

export function parseLine(line) {
  let rest = String(line), prefix = "";
  if (rest.startsWith("@")) rest = rest.slice(rest.indexOf(" ") + 1); // IRCv3 tags: ignored
  if (rest.startsWith(":")) {
    const i = rest.indexOf(" ");
    prefix = rest.slice(1, i);
    rest = rest.slice(i + 1);
  }
  let trailing = null;
  const ti = rest.indexOf(" :");
  if (ti >= 0) { trailing = rest.slice(ti + 2); rest = rest.slice(0, ti); }
  else if (rest.startsWith(":")) { trailing = rest.slice(1); rest = ""; }
  const parts = rest.split(" ").filter(Boolean);
  const command = (parts.shift() || "").toUpperCase();
  const params = trailing === null ? parts : [...parts, trailing];
  const m = prefix.match(/^([^!@]+)(?:!([^@]+))?(?:@(.+))?$/);
  return { prefix, nick: m?.[1] ?? "", user: m?.[2] ?? "", host: m?.[3] ?? "", command, params };
}

export class IrcClient extends EventEmitter {
  constructor({ host, port, tls: useTls = true, nick, username = "helper", realname = "helper", nickservPassword,
    channels = [], userModes = "", connect, burst = 4, intervalMs = 1200, pingMs = 90_000, deadMs = 240_000, now = () => Date.now() } = {}) {
    super();
    Object.assign(this, { host, port: port ?? (useTls ? 6697 : 6667), useTls, wantNick: clean(nick), username, realname, nickservPassword,
      userModes: clean(userModes).replace(/\s+/g, ""),
      burst, intervalMs, pingMs, deadMs, now });
    this.connectFn = connect ?? (() => (useTls ? tls.connect({ host, port: this.port, servername: host }) : net.connect({ host, port: this.port })));
    this.nick = this.wantNick;
    this.channels = new Set(channels.map(low));
    this.joined = new Set();
    this.queue = [];
    this.tokens = burst;
    this.registered = false;
    this.stopped = true;
    this.backoff = 5_000;
    this.prefixModes = { "~": "q", "&": "a", "@": "o", "%": "h", "+": "v" };
    this.isupportPrefix = "~&@%+";
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.#connect();
  }

  stop(reason = "bye") {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.tick);
    if (this.sock) { try { this.sock.write(`QUIT :${clean(reason)}\r\n`); } catch {} this.sock.destroy(); }
    this.sock = null;
    this.registered = false;
    this.joined.clear();
  }

  #connect() {
    this.registered = false;
    this.joined.clear();
    this.buf = "";
    this.lastRx = this.now();
    this.tries = 0;
    this.nick = this.wantNick;
    const sock = this.connectFn();
    this.sock = sock;
    sock.setEncoding?.("utf8");
    sock.on("data", (d) => this.#onData(d));
    sock.on("error", (e) => this.emit("error", e));
    sock.on("close", () => this.#onClose());
    this.#raw(`NICK ${this.nick}`);
    this.#raw(`USER ${clean(this.username) || "helper"} 0 * :${clean(this.realname) || "helper"}`);
    clearInterval(this.tick);
    this.tick = setInterval(() => this.#onTick(), Math.min(250, this.intervalMs));
    this.tick.unref?.();
  }

  #onClose() {
    const was = this.registered;
    this.registered = false;
    this.joined.clear();
    clearInterval(this.tick);
    this.emit("disconnected", { wasRegistered: was });
    if (this.stopped) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 300_000);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.#connect(), wait);
    this.reconnectTimer.unref?.();
  }

  #onTick() {
    const now = this.now();
    // refill the flood-control bucket and send what we can
    if (now - (this.lastRefill ?? 0) >= this.intervalMs) { this.tokens = Math.min(this.burst, this.tokens + 1); this.lastRefill = now; }
    this.#drain();
    if (now - this.lastRx > this.deadMs) { this.emit("error", new Error("connection went quiet")); this.sock?.destroy(); return; }
    if (this.registered && now - (this.lastPing ?? 0) > this.pingMs) { this.lastPing = now; this.#raw(`PING :${now}`); }
    // try to get the wanted nick back now and then
    if (this.registered && low(this.nick) !== low(this.wantNick) && now - (this.lastRegain ?? 0) > 300_000) {
      this.lastRegain = now;
      if (this.nickservPassword) this.#raw(`PRIVMSG NickServ :REGAIN ${this.wantNick} ${this.nickservPassword}`);
      this.#raw(`NICK ${this.wantNick}`);
    }
  }

  #drain() {
    while (this.registered && this.tokens > 0 && this.queue.length) { this.#raw(this.queue.shift()); this.tokens--; }
  }

  #raw(line) {
    try { this.sock?.write(String(line) + "\r\n"); } catch (e) { this.emit("error", e); }
  }

  // Queued, flood-safe sending.
  send(line) { this.queue.push(clean(line)); this.#drain(); }
  say(target, text, { notice = false } = {}) {
    const t = clean(text);
    if (!t || !clean(target)) return;
    // keep lines well under the 512-byte IRC limit
    for (const part of lineParts(t)) this.send(`${notice ? "NOTICE" : "PRIVMSG"} ${clean(target)} :${part}`);
  }
  join(chan) {
    this.channels.add(low(chan));
    if (this.registered && !this.joined.has(low(chan))) this.send(`JOIN ${chan}`);
  }
  part(chan, reason = "") {
    this.channels.delete(low(chan));
    if (this.joined.has(low(chan))) this.send(`PART ${chan}${reason ? ` :${clean(reason)}` : ""}`);
  }
  inChannel(chan) { return this.joined.has(low(chan)); }

  #onData(chunk) {
    this.lastRx = this.now();
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      if (line) this.#handle(parseLine(line), line);
    }
  }

  #prefixToModes(nickWithPrefix) {
    let n = nickWithPrefix, modes = "";
    while (n && this.isupportPrefix.includes(n[0])) { modes += this.prefixModes[n[0]] ?? ""; n = n.slice(1); }
    return { nick: n, modes };
  }

  #handle(m, raw) {
    const me = low(this.nick);
    const p = m.params;
    switch (m.command) {
      case "PING": this.#raw(`PONG :${p.at(-1) ?? ""}`); break;
      case "001":
        this.registered = true;
        this.nick = p[0] || this.nick;
        this.backoff = 5_000;
        if (this.nickservPassword && low(this.nick) === low(this.wantNick)) this.#raw(`PRIVMSG NickServ :IDENTIFY ${this.nickservPassword}`);
        if (this.userModes) this.#raw(`MODE ${this.nick} ${this.userModes}`);
        for (const c of this.channels) this.send(`JOIN ${c}`);
        this.emit("registered", { nick: this.nick });
        break;
      case "005": {
        const pre = p.find((x) => /^PREFIX=/.test(x));
        const mm = pre?.match(/^PREFIX=\(([^)]+)\)(.+)$/);
        if (mm) { this.isupportPrefix = mm[2]; this.prefixModes = Object.fromEntries([...mm[2]].map((c, k) => [c, mm[1][k]])); }
        break;
      }
      case "433": case "436": {
        if (this.registered) break;
        this.tries++;
        this.nick = this.tries === 1 ? `${this.wantNick}_` : `${this.wantNick}_${this.tries}`;
        this.#raw(`NICK ${this.nick}`);
        break;
      }
      case "NICK": {
        const to = p[0];
        if (low(m.nick) === me) this.nick = to;
        this.emit("nick", { old: m.nick, new: to, user: m.user, host: m.host });
        break;
      }
      case "JOIN": {
        const chan = p[0];
        if (low(m.nick) === me) this.joined.add(low(chan));
        this.emit("join", { chan, nick: m.nick, user: m.user, host: m.host, self: low(m.nick) === me });
        break;
      }
      case "PART": {
        const chan = p[0];
        if (low(m.nick) === me) this.joined.delete(low(chan));
        this.emit("part", { chan, nick: m.nick, reason: p[1] ?? "", self: low(m.nick) === me });
        break;
      }
      case "QUIT": this.emit("quit", { nick: m.nick, reason: p[0] ?? "" }); break;
      case "KICK": {
        const [chan, who, reason = ""] = p;
        if (low(who) === me) {
          this.joined.delete(low(chan));
          setTimeout(() => { if (!this.stopped && this.channels.has(low(chan))) this.send(`JOIN ${chan}`); }, 15_000).unref?.();
        }
        this.emit("kick", { chan, nick: who, by: m.nick, reason, self: low(who) === me });
        break;
      }
      case "TOPIC": this.emit("topic", { chan: p[0], topic: p[1] ?? "", by: m.nick }); break;
      case "332": this.emit("topic", { chan: p[1], topic: p[2] ?? "", by: "" }); break;
      case "353": {
        const chan = p[2];
        const list = String(p[3] ?? "").split(" ").filter(Boolean).map((x) => this.#prefixToModes(x));
        this.emit("names", { chan, list });
        break;
      }
      case "366": this.emit("namesEnd", { chan: p[1] }); break;
      case "MODE": {
        const [target, modes = "", ...args] = p;
        if (!/^[#&]/.test(target)) break;
        let sign = "+", ai = 0;
        const changes = [];
        for (const c of modes) {
          if (c === "+" || c === "-") { sign = c; continue; }
          if (Object.values(this.prefixModes).includes(c)) changes.push({ sign, mode: c, nick: args[ai++] });
          else if ("beIkfljL".includes(c)) ai += c === "l" && sign === "-" ? 0 : 1;
        }
        if (changes.length) this.emit("mode", { chan: target, by: m.nick, changes });
        break;
      }
      case "PRIVMSG": case "NOTICE": {
        const [target, text = ""] = p;
        if (!m.nick || m.nick.includes(".")) break; // server notices
        const action = /^\u0001ACTION ([^\u0001]*)\u0001?$/.exec(text);
        if (text.startsWith("\u0001") && !action) {
          if (m.command === "PRIVMSG" && /^\u0001VERSION\u0001?$/.test(text)) this.say(m.nick, "\u0001VERSION openclaw irc helper\u0001", { notice: true });
          break;
        }
        this.emit(m.command === "PRIVMSG" ? "message" : "notice", {
          target, nick: m.nick, user: m.user, host: m.host, text: action ? action[1] : text, action: Boolean(action),
          private: low(target) === me,
        });
        break;
      }
      case "ERROR": this.emit("error", new Error(raw.slice(0, 200))); break;
      default: break;
    }
  }
}
