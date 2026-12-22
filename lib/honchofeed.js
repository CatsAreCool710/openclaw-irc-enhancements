// Channel lines the bot wasn't asked about, sent to Honcho so it learns about people from what
// they say in the channel, not only from what they say to the bot. Lines that reach the bot are
// already sent by the openclaw-honcho plugin with the conversation, so only the others come here.
// They go to one Honcho session per channel, in batches (a minute apart, or 50 lines), with the
// bot's peer observing and each speaker observed. Chatter with nothing to learn from (one-word
// reactions, "lol", single letters, keyboard mashing) is left out.

const clean = (s) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f]+/g, " ").trim();

// Also good as openclaw-honcho noisePatterns ("/source/flags").
export const NOISE_PATTERNS = [
  "/^\\W*(?:[\\p{L}\\p{N}]\\W*){0,3}$/u", // at most three letters or digits: "p", "ok", "lol!"
  "/^\\W*\\S+[,:]?\\s+(?:[\\p{L}\\p{N}]\\W*){0,3}$/u", // a name and a scrap: "juniper p", "bot: ok"
  "/^\\W*(?:l+o+l+|lmf?a+o+|rofl|(?:h+a+){2,}h*|(?:h+e+){2,}|x+d+|omg|wow+|yay+|nice|ok(?:ay)?|yes|yep|yeah|nope|nah|thanks?|ty|np|same|true|oof)\\W*$/iu", // one-word reactions
  "/^\\W*(\\w\\S{0,5})(?:\\W+\\1){2,}\\W*$/iu", // the same scrap over and over: "wyw wyw wyw"
];

export const toRegex = (p) => {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(String(p));
  try { return m ? new RegExp(m[1], m[2]) : null; } catch { return null; }
};

export const sessionIdFor = (chan) => "irc-channel-" + String(chan ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+/, "").slice(0, 80);

export class ChannelFeed {
  constructor({ memory, agentPeer = "agent-main", flushMs = 60_000, maxBatch = 50, maxQueue = 1000,
    noisePatterns = NOISE_PATTERNS, log = {}, now = () => Date.now() } = {}) {
    Object.assign(this, { memory, agentPeer, flushMs, maxBatch, maxQueue, log, now });
    this.noise = noisePatterns.map(toRegex).filter(Boolean);
    this.queue = [];
    this.sessions = new Map(); // session id -> Set of peer ids already in it
    this.timer = null;
    this.busy = false;
    this.failures = 0;
    this.sent = 0;
  }

  isNoise(text) { return this.noise.some((re) => re.test(text)); }

  // Returns true when the line was queued.
  add({ chan, peerId, nick, text, t }) {
    const s = clean(text);
    if (!chan || !peerId || !s || /^[`/!]/.test(s) || this.isNoise(s)) return false;
    this.queue.push({ chan, peerId, nick, text: s.slice(0, 2000), t: t ?? this.now() });
    while (this.queue.length > this.maxQueue) this.queue.shift();
    if (this.queue.length >= this.maxBatch && !this.failures) this.flush();
    else this.#schedule(this.flushMs);
    return true;
  }

  // Forgetting someone: their lines still waiting are dropped too.
  drop(peerIds) {
    const ids = new Set(peerIds);
    const before = this.queue.length;
    this.queue = this.queue.filter((m) => !ids.has(m.peerId));
    return before - this.queue.length;
  }

  #schedule(ms) {
    if (this.timer || !this.queue.length) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, ms);
    this.timer.unref?.();
  }

  async flush() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    clearTimeout(this.timer);
    this.timer = null;
    try {
      while (this.queue.length) {
        const chan = this.queue[0].chan;
        const batch = [];
        for (const m of this.queue) if (m.chan === chan && batch.length < 100) batch.push(m);
        const sid = sessionIdFor(chan);
        if (!this.sessions.has(sid)) {
          await this.memory.ensureSession(sid, { [this.agentPeer]: { observe_me: false, observe_others: true } });
          this.sessions.set(sid, new Set([this.agentPeer]));
        }
        const inSession = this.sessions.get(sid);
        const fresh = [...new Set(batch.map((m) => m.peerId))].filter((p) => !inSession.has(p));
        if (fresh.length) {
          await this.memory.addPeers(sid, Object.fromEntries(fresh.map((p) => [p, { observe_me: true, observe_others: false }])));
          for (const p of fresh) inSession.add(p);
        }
        await this.memory.addMessages(sid, batch.map((m) => ({
          peer_id: m.peerId, content: m.text, created_at: new Date(m.t).toISOString(),
          metadata: { source: "irc-channel", chan: m.chan, nick: m.nick },
        })));
        const sentSet = new Set(batch);
        this.queue = this.queue.filter((m) => !sentSet.has(m));
        this.sent += batch.length;
      }
      this.failures = 0;
    } catch (e) {
      this.failures++;
      this.sessions.clear(); // check the session and its peers again next time
      this.log.warn?.(`irc-enhancements: sending channel lines to Honcho failed (${this.queue.length} waiting): ${e.message}`);
    } finally {
      this.busy = false;
    }
    // after a failure, wait longer each time (up to 30 minutes)
    if (this.queue.length) this.#schedule(this.failures ? Math.min(this.flushMs * 2 ** this.failures, 30 * 60_000) : this.flushMs);
  }

  stop() { clearTimeout(this.timer); this.timer = null; }
}
