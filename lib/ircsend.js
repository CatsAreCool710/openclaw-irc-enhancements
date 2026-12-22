// Minimal one-shot IRC sender for the helper bot: connect as a separate nick,
// join channels only when there's something to say there, send, and quit.
import { lineParts } from "./split.js";
import net from "node:net";
import tls from "node:tls";

const clean = (s) => String(s ?? "").replace(/[\r\n\u0000]+/g, " ").trim();

/**
 * @param {{host:string, port?:number, tls?:boolean, nick:string, username?:string, realname?:string,
 *          messages:{to:string, text:string}[], timeoutMs?:number, connect?:Function}} o
 * @returns {Promise<{sent:number, nick:string}>}
 */
export function sendIrcOnce(o) {
  const msgs = (o.messages ?? []).flatMap((m) => lineParts(clean(m.text)).map((text) => ({ to: clean(m.to), text, notice: m.notice === true })))
    .filter((m) => m.to && m.text);
  if (!msgs.length) return Promise.resolve({ sent: 0, nick: o.nick });
  const port = o.port ?? (o.tls === false ? 6667 : 6697);
  const connect = o.connect ?? (() => (o.tls === false
    ? net.connect({ host: o.host, port })
    : tls.connect({ host: o.host, port, servername: o.host })));
  return new Promise((resolve, reject) => {
    const sock = connect();
    let buf = "", nick = clean(o.nick), tries = 0, done = false, sent = 0;
    const channels = [...new Set(msgs.filter((m) => /^[#&]/.test(m.to)).map((m) => m.to.toLowerCase()))];
    const joined = new Set();
    const timer = setTimeout(() => finish(new Error("IRC send timed out")), o.timeoutMs ?? 30_000);
    const raw = (line) => sock.write(line + "\r\n");
    function finish(err) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { raw("QUIT :done"); } catch {}
      setTimeout(() => sock.destroy(), 300);
      err ? reject(err) : resolve({ sent, nick });
    }
    function flush() {
      for (const m of msgs) {
        if (m.sent) continue;
        if (/^[#&]/.test(m.to) && !joined.has(m.to.toLowerCase())) continue;
        raw(`${m.notice ? "NOTICE" : "PRIVMSG"} ${m.to} :${m.text}`);
        m.sent = true;
        sent++;
      }
      if (msgs.every((m) => m.sent)) {
        for (const c of joined) raw(`PART ${c} :bye`);
        setTimeout(() => finish(), 400);
      }
    }
    sock.setEncoding("utf8");
    sock.on("error", (e) => finish(e));
    sock.on("close", () => finish(sent ? null : new Error("IRC connection closed")));
    sock.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        const parts = line.split(" ");
        const cmd = line.startsWith(":") ? parts[1] : parts[0];
        if (cmd === "PING") raw(`PONG ${line.slice(line.indexOf("PING") + 5)}`);
        else if (cmd === "433" || cmd === "436") {
          if (++tries > 3) return finish(new Error("nick in use"));
          nick = tries === 1 ? `${clean(o.nick)}_` : `${clean(o.nick)}_${tries}`;
          raw(`NICK ${nick}`);
        } else if (cmd === "001") {
          const um = clean(o.userModes).replace(/\s+/g, "");
          if (um) raw(`MODE ${nick} ${um}`);
          if (!channels.length) flush();
          for (const c of channels) raw(`JOIN ${c}`);
        } else if (cmd === "JOIN" && line.startsWith(`:${nick}!`)) {
          joined.add(parts[2].replace(/^:/, "").toLowerCase());
          flush();
        } else if (["471", "473", "474", "475", "477", "403"].includes(cmd)) {
          finish(new Error(`can't join ${parts[3] ?? "channel"} (${cmd})`));
        } else if (cmd === "ERROR") finish(new Error(line.slice(0, 200)));
      }
    });
    raw(`NICK ${nick}`);
    raw(`USER ${clean(o.username) || "helper"} 0 * :${clean(o.realname) || "reminders"}`);
  });
}
