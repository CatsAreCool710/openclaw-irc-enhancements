// Long answers in a channel: send the first part, keep the rest, and send the next part when
// someone says "more". Kinder to screen readers than a wall of lines, and nothing goes private.

// Split text into parts of at most `max` characters, at a line break, sentence end or space.
export function splitParts(text, max) {
  const parts = [];
  let rest = String(text ?? "").trim();
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    const floor = Math.floor(max * 0.5);
    let cut = window.lastIndexOf("\n");
    if (cut < floor) {
      const m = [...window.matchAll(/[.!?](?=\s)/g)].map((x) => x.index + 1).filter((i) => i >= floor);
      cut = m.length ? m.at(-1) : -1;
    }
    if (cut < floor) cut = window.lastIndexOf(" ");
    if (cut < floor) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

const MORE_RE = /^\s*(?:more|more please|go on|continue|keep going)\s*[.!]*\s*$/i;

export class MoreBuffer {
  // 650 + the hint fits two IRC lines (OpenClaw sends at most 350 characters a line)
  constructor({ maxChars = 650, keepMinutes = 15, now = () => Date.now() } = {}) {
    Object.assign(this, { maxChars, keepMs: keepMinutes * 60_000, now });
    this.pending = new Map(); // chan -> { parts, t }
  }
  #hint(left) { return ` (say "more" for the rest: ${left} more part${left === 1 ? "" : "s"})`; }

  // A reply about to be sent. Returns the text to send now (unchanged when it's short enough).
  outgoing(chan, text) {
    const t = String(text ?? "");
    // a bit of slack, so a reply isn't split to save a few words
    if (t.length <= this.maxChars + 50) return t;
    const parts = splitParts(t, this.maxChars);
    if (parts.length < 2) return t;
    const first = parts.shift();
    this.pending.set(String(chan).toLowerCase(), { parts, t: this.now() });
    return first + this.#hint(parts.length);
  }

  has(chan) {
    const p = this.pending.get(String(chan).toLowerCase());
    if (p && this.now() - p.t > this.keepMs) { this.pending.delete(String(chan).toLowerCase()); return false; }
    return Boolean(p?.parts.length);
  }

  #strip(text, nick) {
    let s = String(text ?? "");
    if (nick) {
      const n = nick.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      s = s.replace(new RegExp(`^\\s*@?${n}\\s*[:,]?\\s*`, "i"), "").replace(new RegExp(`[,\\s]+@?${n}\\s*[.!?]*\\s*$`, "i"), "");
    }
    return s;
  }

  // Is this line asking for more? `nick` lets "Echo: more" and "more, Echo" count too.
  isMoreRequest(text, nick) {
    return MORE_RE.test(this.#strip(text, nick));
  }

  // "More. And also tell me X": a request for more followed by something new. Returns the new
  // part (so the next part can be sent and the rest still reach the model), or null.
  leadingMore(text, nick) {
    const m = this.#strip(text, nick).match(/^\s*(?:more|more please|go on|continue|keep going)\s*[.!,;:]+\s*(\S[\s\S]{2,})$/i);
    return m ? m[1].trim() : null;
  }

  // The next part, or null when nothing is waiting.
  next(chan) {
    if (!this.has(chan)) return null;
    const k = String(chan).toLowerCase();
    const p = this.pending.get(k);
    const part = p.parts.shift();
    p.t = this.now();
    if (!p.parts.length) { this.pending.delete(k); return part; }
    return part + this.#hint(p.parts.length);
  }
}
