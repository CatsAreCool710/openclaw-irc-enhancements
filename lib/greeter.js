// Greeting people who join: decides whether a join deserves a hello (the bot says it in its own
// voice), and keeps each person's say in it: nobody is greeted until they ask to be, and they can add a note on how they like to be
// greeted. It stays quiet for quick reconnects, netsplit rejoins, a burst of joins at once, people
// greeted recently, and anyone who hasn't asked for it.
import fs from "node:fs";
import path from "node:path";

const low = (s) => String(s ?? "").toLowerCase();
const HOUR = 3_600_000;

export class Greeter {
  constructor({ file, now = () => Date.now(), minAwayHours = 4, perPersonHours = 12, burstJoins = 4, burstMs = 60_000, splitHoldMs = 15 * 60_000 } = {}) {
    this.file = file;
    this.now = now;
    this.minAwayMs = minAwayHours * HOUR;
    this.perPersonMs = perPersonHours * HOUR;
    this.burstJoins = burstJoins;
    this.burstMs = burstMs;
    this.splitHoldMs = splitHoldMs;
    this.prefs = {}; // nickLower -> { on, note, by, at }: greeted only with on
    this.greeted = {}; // "chan\0nick" -> time
    this.channels = {}; // chanLower -> true / false: switched on or off for the channel (on unless switched off)
    this.loadedMtime = 0;
    this.refresh();
    this.splits = new Map(); // nickLower -> time of a netsplit quit
    this.joins = new Map(); // chanLower -> [times]
  }
  // Settings can be changed from another copy of the plugin (its tools): read them again when the
  // file has changed. Greeting times are merged (the newest wins).
  refresh() {
    if (!this.file) return;
    let mt = 0;
    try { mt = fs.statSync(this.file).mtimeMs; } catch { return; }
    if (mt <= this.loadedMtime) return;
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return; }
    this.loadedMtime = mt;
    this.prefs = saved.prefs ?? {};
    this.channels = saved.channels ?? {};
    for (const [k, t] of Object.entries(saved.greeted ?? {})) if (!(this.greeted[k] >= t)) this.greeted[k] = t;
  }
  save(gone = "") {
    if (!this.file) return;
    // keep greeting times another copy wrote
    try { for (const [k, t] of Object.entries(JSON.parse(fs.readFileSync(this.file, "utf8")).greeted ?? {})) if (!(this.greeted[k] >= t) && !(gone && k.endsWith(`\u0000${gone}`))) this.greeted[k] = t; } catch {}
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const cut = this.now() - 7 * 24 * HOUR;
    for (const [k, t] of Object.entries(this.greeted)) if (t < cut) delete this.greeted[k];
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ prefs: this.prefs, greeted: this.greeted, channels: this.channels }), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    try { this.loadedMtime = fs.statSync(this.file).mtimeMs; } catch {}
  }

  // ---- the channel's switch: null when nobody has switched it ----
  channelOn(chan) { this.refresh(); return this.channels[low(chan)] ?? null; }
  setChannel(chan, on) { this.refresh(); this.channels[low(chan)] = Boolean(on); this.save(); }

  // ---- each person's say ----
  links = new Map(); // nick they're using now -> the nick their choice is saved under
  pref(nick) { this.refresh(); return this.prefs[low(nick)] ?? this.prefs[this.links.get(low(nick))] ?? null; }
  // greetings for this person: on only when they (or an owner) ask
  setOn(nick, on, by = "") {
    this.refresh();
    if (!on) { delete this.prefs[this.links.get(low(nick))]; delete this.prefs[low(nick)]; this.save(); return; }
    const p = (this.prefs[low(nick)] ??= {});
    delete p.off;
    p.on = true;
    p.by = by;
    p.at = this.now();
    this.save();
  }
  setNote(nick, note, by = "") {
    this.refresh();
    const clean = String(note ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 150);
    const p = (this.prefs[low(nick)] ??= {});
    if (clean) { p.note = clean; p.on = true; } else delete p.note; // saying how they like it is asking for it
    delete p.off;
    p.by = by;
    p.at = this.now();
    if (!p.on) delete this.prefs[low(nick)];
    this.save();
  }
  rename(old, to) {
    this.refresh();
    if (/^guest[\d_-]*$/i.test(to)) return; // the server's doing, not theirs
    // their choice stays under the nick they made it with; an away nick only borrows it while they're connected
    const from = this.links.get(low(old)) ?? low(old);
    this.links.delete(low(old));
    if (from !== low(to) && this.prefs[from] && !this.prefs[low(to)]) this.links.set(low(to), from);
  }
  forgetNick(nick) {
    this.refresh();
    const n = low(nick), was = this.links.get(n);
    let gone = Boolean(this.prefs[n] ?? this.prefs[was]);
    delete this.prefs[n]; delete this.prefs[was]; this.links.delete(n);
    for (const k of Object.keys(this.greeted)) if (k.endsWith(`\u0000${n}`)) { delete this.greeted[k]; gone = true; }
    this.save(n);
    return gone ? "greeting settings" : null;
  }

  // ---- what happens in the channel ----
  quit(nick, split) { if (split) this.splits.set(low(nick), this.now()); }
  // Call for every join (before decide): it counts toward a burst.
  joined(chan) {
    const now = this.now();
    const list = (this.joins.get(low(chan)) ?? []).filter((t) => now - t < this.burstMs);
    list.push(now);
    this.joins.set(low(chan), list);
  }
  // Should this join get a hello? lastLeftAt / lastSaidAt: when they last left or spoke (or null).
  decide({ chan, nick, lastLeftAt = null, lastSaidAt = null }) {
    this.refresh();
    const now = this.now();
    const no = (why) => ({ greet: false, why });
    if (!this.pref(nick)?.on) return no("they haven't asked to be greeted");
    if ((this.joins.get(low(chan)) ?? []).filter((t) => now - t < this.burstMs).length > this.burstJoins) return no("a burst of joins at once (a reconnect or netsplit)");
    const split = this.splits.get(low(nick));
    if (split && now - split < this.splitHoldMs) return no("back from a netsplit");
    const last = this.greeted[`${low(chan)}\u0000${low(nick)}`];
    if (last && now - last < this.perPersonMs) return no("greeted recently");
    const seen = Math.max(lastLeftAt ?? 0, lastSaidAt ?? 0);
    if (!seen) return { greet: true, newcomer: true, awayMs: null };
    if (now - seen < this.minAwayMs) return no("only away a little while");
    return { greet: true, newcomer: false, awayMs: now - seen };
  }
  greetedNow(chan, nick) {
    this.refresh();
    this.greeted[`${low(chan)}\u0000${low(nick)}`] = this.now();
    this.save();
  }
}

// "3 hours", "2 days": how long someone was away, for the greeting note
export function awayWords(ms) {
  if (ms == null) return "";
  const h = ms / HOUR;
  if (h < 36) return `${Math.max(1, Math.round(h))} hour${Math.round(h) === 1 ? "" : "s"}`;
  const d = Math.round(h / 24);
  return d < 14 ? `${d} days` : `${Math.round(d / 7)} weeks`;
}
