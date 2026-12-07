// The bot's own channel status (op, half-op...), read from its own live connection: the member list
// the server sends on join (353), mode changes (MODE), and its own joins, parts and kicks. Needs the
// local line hook on OpenClaw's IRC client (scripts/irc-line-hook.mjs). Each line arrives parsed:
// { prefix, command, params, trailing }, with the bot's current nick.
const low = (s) => String(s ?? "").toLowerCase();
const OP = new Set(["q", "a", "o", "h"]); // owner, admin, op, half-op: enough to kick

export class SelfOps {
  constructor({ onChange } = {}) {
    this.onChange = onChange;
    this.reset();
  }
  reset() {
    this.modes = new Map(); // chan -> Set of the bot's own mode letters there
    this.prefixes = { "~": "q", "&": "a", "@": "o", "%": "h", "+": "v" }; // until the server says (005 PREFIX)
    this.withArg = { always: new Set("beIk"), onSet: new Set("l") }; // until the server says (005 CHANMODES)
  }
  #set(chan, next) {
    const k = low(chan), was = this.isOp(chan);
    if (next) this.modes.set(k, next); else this.modes.delete(k);
    if (this.isOp(chan) !== was) this.onChange?.(chan, this.isOp(chan));
  }
  isOp(chan) { return [...(this.modes.get(low(chan)) ?? [])].some((m) => OP.has(m)); }
  known(chan) { return this.modes.has(low(chan)); }
  line(l, me) {
    if (!l?.command) return;
    const cmd = String(l.command).toUpperCase();
    const p = l.params ?? [];
    const from = String(l.prefix ?? "").split("!")[0];
    const isMe = (n) => Boolean(me) && low(n) === low(me);
    switch (cmd) {
      case "001": for (const c of [...this.modes.keys()]) this.#set(c, null); break;
      case "005": {
        for (const tok of p.slice(1)) {
          let m;
          if ((m = /^PREFIX=\(([^)]*)\)(.*)$/i.exec(tok)) && m[1].length === m[2].length) {
            this.prefixes = Object.fromEntries([...m[2]].map((ch, i) => [ch, m[1][i]]));
          } else if ((m = /^CHANMODES=([^,]*),([^,]*),([^,]*),?(.*)$/i.exec(tok))) {
            this.withArg = { always: new Set(m[1] + m[2]), onSet: new Set(m[3]) };
          }
        }
        break;
      }
      case "353": { // RPL_NAMREPLY: me, symbol, #chan :names
        const chan = p[2];
        for (const entry of String(l.trailing ?? p[3] ?? "").split(/\s+/)) {
          let i = 0;
          while (i < entry.length && this.prefixes[entry[i]]) i++;
          const n = entry.slice(i).split("!")[0]; // userhost-in-names
          if (chan && isMe(n)) this.#set(chan, new Set([...entry.slice(0, i)].map((ch) => this.prefixes[ch])));
        }
        break;
      }
      case "JOIN": if (isMe(from)) this.#set(p[0] ?? l.trailing, new Set()); break;
      case "PART": if (isMe(from)) this.#set(p[0], null); break;
      case "KICK": if (isMe(p[1])) this.#set(p[0], null); break;
      case "482": if (p[1]) { const s = new Set(this.modes.get(low(p[1])) ?? []); for (const m of OP) s.delete(m); this.#set(p[1], s); } break; // the server says we aren't
      case "MODE": {
        const chan = p[0];
        if (!/^[#&!+]/.test(String(chan ?? "")) || !this.known(chan)) break;
        // "MODE #c +o Delaney", "MODE #c +o :Delaney" or "MODE #c :+m": the last word may come as the trailing part
        const words = [...p.slice(1), ...(l.trailing != null ? String(l.trailing).split(" ").filter(Boolean) : [])];
        const changes = String(words[0] ?? "");
        const rest = words.slice(1);
        let sign = "+", a = 0;
        const mine = new Set(this.modes.get(low(chan)));
        const roles = new Set(Object.values(this.prefixes));
        for (const ch of changes) {
          if (ch === "+" || ch === "-") { sign = ch; continue; }
          const takes = roles.has(ch) || this.withArg.always.has(ch) || (sign === "+" && this.withArg.onSet.has(ch));
          const arg = takes ? rest[a++] : undefined;
          if (roles.has(ch) && isMe(arg)) { if (sign === "+") mine.add(ch); else mine.delete(ch); }
        }
        this.#set(chan, mine);
        break;
      }
      default: break;
    }
  }
}
