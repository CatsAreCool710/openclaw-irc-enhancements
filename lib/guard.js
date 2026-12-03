// Flood and loop protection. Limits how often one person, and a whole channel, can make the bot
// reply, and spots a bot-to-bot loop (another nick answering the bot within seconds, over and over)
// and ignores that nick for a while. Owners are never limited.
const low = (s) => String(s ?? "").toLowerCase();

export class Guard {
  constructor({ perPersonPerMinute = 6, perChannelPerMinute = 15, loopTurns = 4, loopFastMs = 5_000, loopBlockMinutes = 30, now = () => Date.now() } = {}) {
    Object.assign(this, { perPersonPerMinute, perChannelPerMinute, loopTurns, loopFastMs, loopBlockMs: loopBlockMinutes * 60_000, now });
    this.person = new Map(); // nick -> [times]
    this.chanReplies = new Map(); // chan -> [times]
    this.lastReply = new Map(); // chan -> time
    this.streak = new Map(); // chan\0nick -> count of fast answers in a row
    this.blocked = new Map(); // nick -> until
  }
  #recent(map, key, windowMs) {
    const t = this.now();
    const list = (map.get(key) ?? []).filter((x) => t - x < windowMs);
    map.set(key, list);
    return list;
  }
  isBlocked(nick) {
    const until = this.blocked.get(low(nick));
    if (until && until > this.now()) return true;
    if (until) this.blocked.delete(low(nick));
    return false;
  }
  // A line is about to reach the bot. Returns { ok, reason, newlyBlocked }.
  inbound({ chan, nick, isOwner = false }) {
    if (isOwner) return { ok: true };
    const n = low(nick), t = this.now();
    if (this.isBlocked(n)) return { ok: false, reason: "loop cool-down" };
    // bot loop: this nick keeps answering the bot within a few seconds of its replies
    const key = `${low(chan)}\u0000${n}`;
    const last = this.lastReply.get(low(chan));
    const fast = last && t - last < this.loopFastMs && this.lastReplyTo?.get(low(chan)) === n;
    const s = fast ? (this.streak.get(key) ?? 0) + 1 : 0;
    this.streak.set(key, s);
    if (s >= this.loopTurns) {
      this.blocked.set(n, t + this.loopBlockMs);
      this.streak.set(key, 0);
      return { ok: false, reason: "bot loop", newlyBlocked: true };
    }
    if (this.#recent(this.person, n, 60_000).length >= this.perPersonPerMinute) return { ok: false, reason: "too many lines a minute" };
    if (this.#recent(this.chanReplies, low(chan), 60_000).length >= this.perChannelPerMinute) return { ok: false, reason: "channel busy (reply cap)" };
    this.person.get(n).push(t);
    return { ok: true };
  }
  // The bot replied in a channel (to whoever it was talking to).
  reply({ chan, to }) {
    const t = this.now();
    this.#recent(this.chanReplies, low(chan), 60_000).push(t);
    this.lastReply.set(low(chan), t);
    (this.lastReplyTo ??= new Map()).set(low(chan), low(to));
  }
  unblock(nick) { return this.blocked.delete(low(nick)); }
  blockedList() {
    const t = this.now();
    return [...this.blocked].filter(([, u]) => u > t).map(([n, u]) => ({ nick: n, minutes: Math.ceil((u - t) / 60_000) }));
  }
}
