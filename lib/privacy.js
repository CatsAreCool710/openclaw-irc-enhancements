// Privacy for people in public channels: opt out of being logged and remembered, and "forget me",
// which clears what this plugin keeps about a nick and asks other plugins to do the same.
import fs from "node:fs";
import path from "node:path";

const low = (s) => String(s ?? "").toLowerCase();
// Other plugins register a forgetter: (globalThis[FORGET] ??= new Map()).set("id", (nick) => "what was removed")
export const FORGET = Symbol.for("openclaw.irc-enhancements.forget");

export class Privacy {
  constructor({ file, now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    try { this.optedOut = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.optedOut = {}; }
  }
  #save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.optedOut, null, 1), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
  // a new nick keeps the old one's choice
  rename(old, to) { if (this.isOptedOut(old) && to && !this.isOptedOut(to) && !/^guest[\d_-]*$/i.test(to)) this.optOut(to); }
  isOptedOut(nick) { return Boolean(this.optedOut[low(nick)]); }
  optOut(nick) { this.optedOut[low(nick)] = { nick, since: this.now() }; this.#save(); }
  optIn(nick) { const had = this.isOptedOut(nick); delete this.optedOut[low(nick)]; this.#save(); return had; }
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
