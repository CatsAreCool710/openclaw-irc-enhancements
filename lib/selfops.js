// The bot's own channel status (op, half-op...), read from its own live connection: the member list
// the server sends on join (353), mode changes (MODE), and joins, parts, kicks, quits and nick changes.
// It follows everyone's rank too, because servers won't let an op kick someone who outranks them
// (UnrealIRCd: an op can't kick an admin or owner) and refuse it quietly. Needs the
// local line hook on OpenClaw's IRC client (scripts/irc-line-hook.mjs). Each line arrives parsed:
// { prefix, command, params, trailing }, with the bot's current nick.
const low = (s) => String(s ?? "").toLowerCase();
const OP = new Set(["q", "a", "o", "h"]); // owner, admin, op, half-op: enough to kick
const RANK = { q: 4, a: 3, o: 2, h: 1 };
const rankOf = (set) => Math.max(0, ...[...(set ?? [])].map((m) => RANK[m] ?? 0));

export class SelfOps {
  constructor({ onChange } = {}) {
    this.onChange = onChange;
    this.reset();
  }
  reset() {
    this.modes = new Map(); // chan -> Set of the bot's own mode letters there
    this.members = new Map(); // chan -> Map(nickLower -> Set of mode letters)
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
  // a member's rank letters, or null when they aren't seen in the channel
  memberModes(chan, nick) { return this.members.get(low(chan))?.get(low(nick)) ?? null; }
  // can the bot kick this nick there? Kicking needs half-op or above, and they mustn't be protected
  // from the bot's rank (below). null when the channel isn't followed.
  canKick(chan, nick) {
    if (!this.known(chan)) return null;
    const mine = rankOf(this.modes.get(low(chan)));
    if (mine < 1) return { ok: false, why: "I'm not an operator there" };
    const theirs = this.memberModes(chan, nick);
    if (!theirs) return { ok: false, why: `${nick} isn't in ${chan}` };
    // UnrealIRCd's rule: ops may kick ops; an admin is safe from ops and half-ops, an owner from
    // everyone but owners, and an op from half-ops. Anything else the server refuses shows up in the log.
    const t = rankOf(theirs);
    if ((t === 4 && mine < 4) || (t === 3 && mine < 3) || (t === 2 && mine < 2)) return { ok: false, why: `${nick} outranks me in ${chan}`, outranked: true };
    return { ok: true };
  }
  #member(chan, nick, fn) {
    const m = this.members.get(low(chan));
    if (!m) return;
    const k = low(nick);
    const next = fn(m.get(k));
    if (next) m.set(k, next); else m.delete(k);
  }
  line(l, me) {
    if (!l?.command) return;
    const cmd = String(l.command).toUpperCase();
    const p = l.params ?? [];
    const from = String(l.prefix ?? "").split("!")[0];
    const isMe = (n) => Boolean(me) && low(n) === low(me);
    switch (cmd) {
      case "001": for (const c of [...this.modes.keys()]) this.#set(c, null); this.members.clear(); break;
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
          if (!chan || !n) continue;
          const ranks = new Set([...entry.slice(0, i)].map((ch) => this.prefixes[ch]));
          if (!this.members.has(low(chan))) this.members.set(low(chan), new Map());
          this.members.get(low(chan)).set(low(n), ranks);
          if (isMe(n)) this.#set(chan, ranks);
        }
        break;
      }
      case "JOIN": {
        const chan = p[0] ?? l.trailing;
        if (isMe(from)) { this.members.set(low(chan), new Map()); this.#set(chan, new Set()); }
        this.#member(chan, from, () => new Set());
        break;
      }
      case "PART": if (isMe(from)) { this.members.delete(low(p[0])); this.#set(p[0], null); } else this.#member(p[0], from, () => null); break;
      case "KICK": if (isMe(p[1])) { this.members.delete(low(p[0])); this.#set(p[0], null); } else this.#member(p[0], p[1], () => null); break;
      case "QUIT": for (const c of this.members.keys()) this.#member(c, from, () => null); break;
      case "NICK": {
        const to = p[0] ?? l.trailing;
        if (!to) break;
        for (const c of this.members.keys()) { const had = this.memberModes(c, from); if (had) { this.#member(c, from, () => null); this.#member(c, to, () => had); } }
        break;
      }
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
          if (roles.has(ch) && arg) this.#member(chan, arg, (had) => { const s = new Set(had ?? []); if (sign === "+") s.add(ch); else s.delete(ch); return s; });
        }
        this.#set(chan, mine);
        break;
      }
      default: break;
    }
  }
}
