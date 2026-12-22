// Presence: what the bot's own connection (lib/livepresence.js) or the helper sees in each channel. Who's here (with op/voice modes),
// the topic, recent joins/parts/quits/kicks, nick changes, nicks that belong to the same person
// (same user@host), and whether the main bot is actually in the channel.
import fs from "node:fs";
import path from "node:path";

const low = (s) => String(s ?? "").toLowerCase();
const OP_MODES = new Set(["q", "a", "o", "h"]); // owner, admin, op, half-op

export class Presence {
  constructor({ file, now = () => Date.now(), keepEvents = 500 } = {}) {
    this.file = file;
    this.now = now;
    this.keepEvents = keepEvents;
    this.chans = new Map(); // chan -> { topic, topicBy, members: Map(nickLower -> { nick, modes:Set, userhost }) }
    this.events = []; // { t, chan, nick, kind, detail }
    this.people = {}; // userhostLower -> [nicks]
    this.loadedMtime = 0;
    this.refresh(true);
  }
  // The copy that follows the connection saves; other copies of the plugin (tools can run in
  // another one) read the file again whenever it has changed.
  refresh(first = false) {
    if (!this.file) return;
    let mt = 0;
    try { mt = fs.statSync(this.file).mtimeMs; } catch { return; }
    if (!first && mt <= this.loadedMtime) return;
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return; }
    if (!first) this.loadedMtime = mt; // (the first look leaves it, so another copy's first refresh reads who's where)
    this.events = saved.events ?? [];
    this.people = saved.people ?? {};
    if (first) return; // who's where: only from the live connection, or the live copy's saves
    this.chans = new Map(Object.entries(saved.chans ?? {}).map(([k, c]) => [k, {
      name: c.name, topic: c.topic ?? "", topicBy: c.topicBy ?? "",
      members: new Map((c.members ?? []).map((m) => [low(m.nick), { nick: m.nick, modes: new Set(m.modes ?? []), userhost: m.userhost ?? "" }])) }]));
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const chans = Object.fromEntries([...this.chans].map(([k, c]) => [k, { name: c.name, topic: c.topic, topicBy: c.topicBy,
      members: [...c.members.values()].map((m) => ({ nick: m.nick, modes: [...m.modes], userhost: m.userhost })) }]));
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ events: this.events.slice(-this.keepEvents), people: this.people, chans, savedAt: this.now() }), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    try { this.loadedMtime = fs.statSync(this.file).mtimeMs; } catch {}
  }
  #chan(c) {
    if (!this.chans.has(low(c))) this.chans.set(low(c), { name: c, topic: "", topicBy: "", members: new Map() });
    return this.chans.get(low(c));
  }
  #event(chan, nick, kind, detail = "") {
    if (this.optedOut?.(nick)) return; // asked not to be kept (who's here right now is still known)
    this.events.push({ t: this.now(), chan, nick, kind, detail: String(detail).slice(0, 160) });
    if (this.events.length > this.keepEvents * 1.2) this.events = this.events.slice(-this.keepEvents);
    this.dirty = true;
  }
  #learn(nick, user, host) {
    if (!user || !host || this.optedOut?.(nick)) return;
    const key = low(`${user}@${host}`);
    const list = (this.people[key] ??= []);
    if (!list.some((n) => low(n) === low(nick))) { list.push(nick); if (list.length > 8) list.shift(); this.dirty = true; }
  }

  // ---- events from the IRC client ----
  names(chan, list) {
    const c = this.#chan(chan);
    for (const { nick, modes } of list) c.members.set(low(nick), { nick, modes: new Set(modes), userhost: c.members.get(low(nick))?.userhost ?? "" });
    this.dirty = true;
  }
  join({ chan, nick, user, host, self }) {
    const c = this.#chan(chan);
    if (self) c.members.clear();
    c.members.set(low(nick), { nick, modes: new Set(), userhost: user && host ? `${user}@${host}` : "" });
    this.#learn(nick, user, host);
    if (!self) this.#event(chan, nick, "joined");
  }
  part({ chan, nick, reason, self }) {
    const c = this.#chan(chan);
    if (self) { c.members.clear(); return; }
    c.members.delete(low(nick));
    this.#event(chan, nick, "left", reason);
  }
  quit({ nick, reason }) {
    for (const c of this.chans.values()) if (c.members.delete(low(nick))) this.#event(c.name, nick, "quit", reason);
  }
  kick({ chan, nick, by, reason, self }) {
    const c = this.#chan(chan);
    if (self) c.members.clear(); else c.members.delete(low(nick));
    this.#event(chan, nick, "kicked", `by ${by}${reason ? `: ${reason}` : ""}`);
  }
  nick({ old, new: to, user, host }) {
    const hidden = Boolean(this.optedOut?.(old) || this.optedOut?.(to)); // neither nick gives the other away
    for (const c of this.chans.values()) {
      const m = c.members.get(low(old));
      if (m) { c.members.delete(low(old)); c.members.set(low(to), { ...m, nick: to }); if (!hidden) this.#event(c.name, old, "nick", to); }
    }
    if (hidden) return;
    this.#learn(old, user, host);
    this.#learn(to, user, host);
  }
  // "forget me": their comings and goings, and the addresses they've used (they stay in the live member list)
  forgetNick(nick) {
    this.refresh();
    const n = low(nick), was = this.events.length;
    this.events = this.events.filter((e) => low(e.nick) !== n && !(e.kind === "nick" && low(e.detail) === n));
    let gone = this.events.length !== was;
    for (const [k, list] of Object.entries(this.people)) {
      const keep = list.filter((x) => low(x) !== n);
      if (keep.length === list.length) continue;
      gone = true;
      if (keep.length) this.people[k] = keep; else delete this.people[k];
    }
    if (gone) { this.dirty = true; this.save(); }
    return gone ? "joins and leaves" : null;
  }
  topic({ chan, topic, by }) {
    const c = this.#chan(chan);
    c.topic = topic;
    c.topicBy = by;
    this.dirty = true;
  }
  mode({ chan, changes }) {
    const c = this.#chan(chan);
    for (const { sign, mode, nick } of changes) {
      const m = c.members.get(low(nick));
      if (!m) continue;
      if (sign === "+") m.modes.add(mode); else m.modes.delete(mode);
    }
  }
  setModes(chan, nick, modes) {
    const m = this.chans.get(low(chan))?.members.get(low(nick));
    if (m) { m.modes = new Set(modes); this.dirty = true; }
  }
  // Comings and goings in a channel (or everywhere) since some time, newest last; nick: just theirs.
  history(chan, { sinceMs = 6 * 3_600_000, nick } = {}) {
    const since = this.now() - sinceMs, n = low(nick);
    return this.events.filter((e) => e.t >= since && (!chan || low(e.chan) === low(chan)) &&
      (!nick || low(e.nick) === n || (e.kind === "nick" && low(e.detail) === n)));
  }
  // When this person last left (left, quit, was kicked): the newest such event, or null.
  lastLeft(nick, chan) {
    const n = low(nick);
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (low(e.nick) === n && ["left", "quit", "kicked"].includes(e.kind) && (!chan || low(e.chan) === low(chan))) return e;
    }
    return null;
  }
  // The helper lost the connection: we no longer know who's where.
  reset() { for (const c of this.chans.values()) c.members.clear(); this.dirty = true; }

  // ---- questions ----
  here(chan) { return [...(this.chans.get(low(chan))?.members.values() ?? [])].map((m) => m.nick); }
  isHere(chan, nick) { return this.chans.get(low(chan))?.members.has(low(nick)) ?? false; }
  isOp(chan, nick) {
    const m = this.chans.get(low(chan))?.members.get(low(nick));
    return Boolean(m && [...m.modes].some((x) => OP_MODES.has(x)));
  }
  topicOf(chan) { return this.chans.get(low(chan))?.topic ?? ""; }
  // Other nicks seen from the same user@host as this nick.
  alsoKnownAs(nick) {
    const n = low(nick);
    const out = new Set();
    for (const list of Object.values(this.people)) if (list.some((x) => low(x) === n)) for (const x of list) if (low(x) !== n) out.add(x);
    return [...out];
  }
  lastEvent(nick, chan) {
    const n = low(nick);
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if ((low(e.nick) === n || (e.kind === "nick" && low(e.detail) === n)) && (!chan || low(e.chan) === low(chan))) return e;
    }
    return null;
  }
  recent(chan, sinceMs) {
    const since = this.now() - sinceMs;
    return this.events.filter((e) => e.t >= since && (!chan || low(e.chan) === low(chan)));
  }
  describeHere(chan) {
    const list = [...(this.chans.get(low(chan))?.members.values() ?? [])];
    if (!list.length) return `I can't see who's in ${chan} right now.`;
    const ops = list.filter((m) => [...m.modes].some((x) => OP_MODES.has(x))).map((m) => m.nick);
    const voiced = list.filter((m) => m.modes.has("v") && !ops.includes(m.nick)).map((m) => m.nick);
    const rest = list.filter((m) => !ops.includes(m.nick) && !voiced.includes(m.nick)).map((m) => m.nick);
    return `${list.length} in ${chan}. Ops: ${ops.join(", ") || "none"}. Voiced: ${voiced.join(", ") || "none"}. Others: ${rest.join(", ") || "none"}.`;
  }
}
