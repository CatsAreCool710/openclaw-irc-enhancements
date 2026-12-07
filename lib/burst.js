// Quick second lines. People often split one thought over two lines a couple of seconds apart
// ("wait the server is only 4 inches?" ... "tall?"). Each line used to start its own bot turn, and the
// second turn answered the same question again. A line from the same person in the same channel,
// within a few seconds of their previous one and before the bot has replied, is treated as part of
// that first line:
//   fold        the first line is still waiting for its turn: add this one to it
//   background  the bot is already answering the first: hand this one over as channel background
//               (only when it isn't addressed to the bot by name; a named question still gets its turn)
//   dispatch    anything else: an ordinary new turn
const low = (s) => String(s ?? "").toLowerCase();

export class Bursts {
  constructor({ windowMs = 4000 } = {}) {
    this.windowMs = windowMs;
    this.map = new Map(); // "chan|nick" -> { at, replied, data }
  }

  #key(chan, nick) { return `${low(chan)}|${low(nick)}`; }

  /** What to do with a line that passed the gate. `isWaiting(data)` says whether the earlier line's turn hasn't started yet. */
  decide({ chan, nick, direct, now, isWaiting }) {
    if (!(this.windowMs > 0)) return { action: "dispatch" };
    const prev = this.map.get(this.#key(chan, nick));
    if (!prev || prev.replied || now - prev.at > this.windowMs) return { action: "dispatch" };
    if (isWaiting(prev.data)) { prev.at = now; return { action: "fold", data: prev.data }; }
    if (!direct) { prev.at = now; return { action: "background", data: prev.data }; }
    return { action: "dispatch" };
  }

  /** A line was dispatched as a new turn. */
  started({ chan, nick, now, data }) {
    for (const [k, v] of this.map) if (now - v.at > this.windowMs * 4) this.map.delete(k);
    this.map.set(this.#key(chan, nick), { at: now, replied: false, data });
  }

  /** The bot said something in the channel: lines after this are reactions, not continuations. */
  replied(chan) {
    const prefix = `${low(chan)}|`;
    for (const [k, v] of this.map) if (k.startsWith(prefix)) v.replied = true;
  }
}
