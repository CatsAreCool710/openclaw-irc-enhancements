// Privacy for people in public channels: opt out of being logged and remembered, and "forget me",
// which clears what this plugin keeps about a nick and asks other plugins to do the same.
import { SharedJson } from "./sharedjson.js";

const low = (s) => String(s ?? "").toLowerCase();
// Other plugins register a forgetter: (globalThis[FORGET] ??= new Map()).set("id", (nick) => "what was removed")
export const FORGET = Symbol.for("openclaw.irc-enhancements.forget");

export class Privacy {
  // links: nick -> the opted-out nick it was changed from, for this connection only (never saved: a
  // nick change mustn't decide for whoever owns that nick). Shared by both copies of the plugin.
  constructor({ file, now = () => Date.now(), links = new Map() } = {}) {
    this.now = now;
    this.links = links;
    this.store = new SharedJson(file, () => ({}));
  }
  get optedOut() { return this.store.get(); }
  isOptedOut(nick) { const n = low(nick); return Boolean(this.optedOut[n] || (this.links.has(n) && this.optedOut[this.links.get(n)])); }
  optOut(nick) { this.optedOut[low(nick)] = { nick, since: this.now() }; this.store.save(); }
  optIn(nick) {
    const n = low(nick), had = this.isOptedOut(n);
    for (const k of [n, this.links.get(n)]) if (k) delete this.optedOut[k];
    this.links.delete(n);
    this.store.save();
    return had;
  }
  // someone who opted out changed nick: the new one is left out too while they're on it.
  // known(nick): someone else's nick (an owner's, or one with a history here), so nothing carries over
  rename(old, to, known = () => false) {
    const o = low(old), n = low(to), from = this.links.get(o) ?? (this.optedOut[o] ? o : null);
    this.links.delete(o);
    if (from && n && n !== from && !this.optedOut[n] && !known(to)) this.links.set(n, from);
  }
  gone(nick) { this.links.delete(low(nick)); }
  // Ask every registered forgetter (this plugin's own parts and other plugins) to drop a nick.
  forgetEverywhere(nick, local = []) {
    const done = [];
    for (const fn of local) { try { const r = fn(nick); if (r) done.push(r); } catch { /* keep going */ } }
    const reg = globalThis[FORGET];
    if (reg instanceof Map) for (const [id, fn] of reg) {
      try { const r = fn(nick); if (r) done.push(`${id}: ${r}`); } catch { /* keep going */ }
    }
    return done;
  }
}

export const POLICY = (logDays, extra = "") =>
  `What I keep about people here: the channel's lines for ${logDays} days (for seen, search and catch-up), karma, quotes people saved, ` +
  `messages waiting for someone, reminders and birthdays people set, and short notes people asked me to remember. ${extra}` +
  `Anyone can say "don't log me" to stop being logged and remembered, or "forget me" to clear what I have about them.`;
