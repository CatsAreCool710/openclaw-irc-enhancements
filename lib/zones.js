// Per-person time zones: people tell the bot where they are once, and it can say what time it is
// for them, and set their reminders and birthdays in their own time.
import fs from "node:fs";
import path from "node:path";
import { resolveZone } from "./reminders.js";

const low = (s) => String(s ?? "").toLowerCase();

export function validZone(zone) {
  const z = String(zone ?? "").trim();
  if (!z) return "";
  // US short names first: on its own "EST" would mean Panama, an hour off all summer
  if (/^[ecmpah]k?[sd]?t$/i.test(z) && resolveZone(z)) return resolveZone(z);
  try { return new Intl.DateTimeFormat("en-US", { timeZone: z }).resolvedOptions().timeZone; } catch { return ""; }
}

// Minutes a zone is ahead of UTC at a moment.
export function offsetMinutes(zone, t = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) - Math.floor(t / 60_000) * 60_000) / 60_000);
}

export function localTime(zone, t = Date.now()) {
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", hour: "numeric", minute: "2-digit" }).format(new Date(t));
}

function diffWords(mins) {
  if (!mins) return "the same time as";
  const h = Math.floor(Math.abs(mins) / 60), m = Math.abs(mins) % 60;
  const amount = [h ? `${h} hour${h === 1 ? "" : "s"}` : "", m ? `${m} minutes` : ""].filter(Boolean).join(" ");
  return `${amount} ${mins > 0 ? "ahead of" : "behind"}`;
}

export class PersonZones {
  constructor({ file, now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.#load();
  }
  // the plugin is loaded twice and either copy may set one: reread the file when it changes
  #load() {
    try { this.mtime = fs.statSync(this.file).mtimeMs; this.zones = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { this.zones ??= {}; }
  }
  #fresh() { try { if (this.file && fs.statSync(this.file).mtimeMs !== this.mtime) this.#load(); } catch { /* no file yet */ } }
  #save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.zones, null, 1), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
  get(nick) { this.#fresh(); return this.zones[low(nick)]?.zone ?? ""; }
  set({ nick, zone, by, isAdmin = false }) {
    if (!nick) return { ok: false, message: "Whose time zone?" };
    if (!isAdmin && low(nick) !== low(by)) return { ok: false, message: `Only ${nick} (or an owner) can set ${nick}'s time zone.` };
    const z = validZone(zone);
    if (!z) return { ok: false, message: `"${zone}" isn't a time zone I know. Use a name like America/Anchorage, Europe/London or Asia/Tokyo.` };
    this.#fresh();
    this.zones[low(nick)] = { nick, zone: z, by, t: this.now() };
    this.#save();
    try { this.mtime = fs.statSync(this.file).mtimeMs; } catch { /* */ }
    return { ok: true, message: `Saved: ${nick} is on ${z} time (it's ${localTime(z, this.now())} there).` };
  }
  forgetNick(nick) {
    this.#fresh();
    if (!this.zones[low(nick)]) return "";
    delete this.zones[low(nick)];
    this.#save();
    return "time zone";
  }
  // "What time is it for dave", compared with the asker's own zone (or the default).
  describe(nick, { askerZone, defaultZone = "UTC", asker } = {}) {
    const z = this.get(nick);
    if (!z) return { ok: false, message: `I don't know ${nick}'s time zone. They can tell me where they are and I'll remember it.` };
    const t = this.now();
    const base = askerZone || defaultZone;
    const rel = low(nick) === low(asker) ? "" : `, ${diffWords(offsetMinutes(z, t) - offsetMinutes(base, t))} ${askerZone ? "you" : `${base} time`}`;
    return { ok: true, message: `It's ${localTime(z, t)} for ${nick} (${z}${rel}).` };
  }
}
