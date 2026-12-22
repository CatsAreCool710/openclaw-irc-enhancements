// Reminders held by the plugin and delivered by the helper bot's own short IRC connection.
// fixed arguments. The reminder runs as a tool-less agent turn (so reminder text can't make it do
// anything) and is announced to IRC. Limits keep the channel from being spammed.

import fs from "node:fs";
import path from "node:path";
import { randomInt } from "node:crypto";

const low = (s) => String(s ?? "").toLowerCase();
const nickOk = (s) => /^[A-Za-z_\[\]\\`^{}|][\w\-\[\]\\`^{}|]{0,31}$/.test(String(s ?? ""));
const oneLine = (s, max) => String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// Offset (minutes) of an IANA zone at a given instant, e.g. -540 for AKST.
function tzOffsetMin(t, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(t)).map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(t / 1000) * 1000) / 60_000);
}
// UTC ms for a wall-clock time in a zone.
function zonedToUtc(y, mo, d, h, mi, timeZone) {
  let guess = Date.UTC(y, mo, d, h, mi);
  for (let i = 0; i < 2; i++) guess = Date.UTC(y, mo, d, h, mi) - tzOffsetMin(guess, timeZone) * 60_000;
  return guess;
}
function wallParts(t, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" })
      .formatToParts(new Date(t)).map((x) => [x.type, x.value]),
  );
  return { y: +p.year, mo: +p.month - 1, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd: p.weekday };
}

// Returns UTC ms or null. Understands "20m", "1h30m", "in 2 hours", "90 minutes", "6pm",
// "at 18:30", "tomorrow at 9am", "tomorrow 9:15am", and ISO timestamps.
export function parseWhen(when, now, timeZone = "UTC") {
  const s = low(when).trim().replace(/^in\s+/, "").replace(/\s+from now$/, "");
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}/.test(s)) {
    if (/(?:z|[+-]\d{2}:?\d{2})$/.test(s)) { const t = Date.parse(when); return Number.isFinite(t) ? t : null; }
    const m = /^(\d{4})-(\d{2})-(\d{2})t(\d{2}):(\d{2})/.exec(s); // no offset: the asker's own time
    return +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31 && +m[4] <= 23 && +m[5] <= 59 ? zonedToUtc(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], timeZone) : null;
  }
  const units = { s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3, m: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4,
    h: 36e5, hr: 36e5, hrs: 36e5, hour: 36e5, hours: 36e5, d: 864e5, day: 864e5, days: 864e5 };
  const sr = s.replace(/\band\b|,/g, " ").replace(/\s+/g, " ").trim();
  const rel = [...sr.matchAll(/(?:^|\s|(?<=[a-z]))(\d+(?:\.\d+)?|half an?|an?)\s*([a-z]+)/g)];
  if (rel.length && rel.every((m) => units[m[2]]) &&
      rel.map((m) => m[0]).join("").replace(/\s/g, "") === sr.replace(/\s/g, "")) {
    let total = 0;
    for (const m of rel) total += (m[1].startsWith("half") ? 0.5 : /^an?$/.test(m[1]) ? 1 : Number(m[1])) * units[m[2]];
    return total > 0 ? now + total : null;
  }
  const clock = s.match(/^(?:(today|tomorrow|tonight)\s*)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:\s+(today|tomorrow|tonight))?$/);
  if (clock) {
    let h = Number(clock[2]);
    const mi = Number(clock[3] ?? 0);
    const ap = clock[4]?.[0];
    const day = clock[1] ?? clock[5];
    if (mi > 59 || h > 23 || (ap && (h < 1 || h > 12))) return null;
    if (ap === "p" && h < 12) h += 12;
    if (ap === "a" && h === 12) h = 0;
    const w = wallParts(now, timeZone);
    // "tonight at 12", "tonight at 2": after midnight (said in the small hours, that's today)
    if (day === "tonight" && (ap ? ap === "a" && h < 5 : h === 12 || h < 5)) return zonedToUtc(w.y, w.mo, w.d + (w.h >= 5 ? 1 : 0), h % 12, mi, timeZone);
    if (!ap && day === "tonight" && h < 12) h += 12;
    let t = zonedToUtc(w.y, w.mo, w.d + (day === "tomorrow" ? 1 : 0), h, mi, timeZone);
    if (!ap && (!day || day === "today") && t <= now && h < 12 && zonedToUtc(w.y, w.mo, w.d, h + 12, mi, timeZone) > now)
      t = zonedToUtc(w.y, w.mo, w.d, h + 12, mi, timeZone); // "at 6" in the afternoon means 6pm
    else if (t <= now && day !== "tomorrow") t = zonedToUtc(w.y, w.mo, w.d + 1, h, mi, timeZone);
    return t;
  }
  return null;
}

const ZONE_ALIASES = {
  alaska: "America/Anchorage", akst: "America/Anchorage", akdt: "America/Anchorage",
  hawaii: "Pacific/Honolulu", hst: "Pacific/Honolulu",
  pacific: "America/Los_Angeles", pst: "America/Los_Angeles", pdt: "America/Los_Angeles", pt: "America/Los_Angeles",
  mountain: "America/Denver", mst: "America/Denver", mdt: "America/Denver", arizona: "America/Phoenix",
  central: "America/Chicago", cst: "America/Chicago", cdt: "America/Chicago", ct: "America/Chicago",
  eastern: "America/New_York", est: "America/New_York", edt: "America/New_York", et: "America/New_York",
  atlantic: "America/Halifax", newfoundland: "America/St_Johns",
  uk: "Europe/London", britain: "Europe/London", london: "Europe/London", gmt: "Europe/London", bst: "Europe/London",
  ireland: "Europe/Dublin", cet: "Europe/Berlin", cest: "Europe/Berlin", germany: "Europe/Berlin", france: "Europe/Paris",
  netherlands: "Europe/Amsterdam", spain: "Europe/Madrid", italy: "Europe/Rome", sweden: "Europe/Stockholm",
  finland: "Europe/Helsinki", eet: "Europe/Helsinki", india: "Asia/Kolkata", ist: "Asia/Kolkata",
  japan: "Asia/Tokyo", jst: "Asia/Tokyo", china: "Asia/Shanghai", singapore: "Asia/Singapore",
  sydney: "Australia/Sydney", melbourne: "Australia/Melbourne", aest: "Australia/Sydney", perth: "Australia/Perth",
  "new zealand": "Pacific/Auckland", nz: "Pacific/Auckland", nzst: "Pacific/Auckland", brazil: "America/Sao_Paulo",
  utc: "UTC", z: "UTC",
};
// Accepts an IANA zone ("Europe/Berlin"), a common name ("eastern", "uk") or "UTC+2"-style offsets.
export function resolveZone(z) {
  if (!z) return null;
  const s = String(z).trim();
  const alias = ZONE_ALIASES[s.toLowerCase()];
  if (alias) return alias;
  const off = s.match(/^(?:utc|gmt)\s*([+-])\s*(\d{1,2})$/i);
  if (off) {
    const h = Number(off[2]);
    if (h > 14) return null;
    // Etc/GMT signs are inverted: UTC+2 is Etc/GMT-2
    return h === 0 ? "UTC" : `Etc/GMT${off[1] === "+" ? "-" : "+"}${h}`;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: s });
    return s;
  } catch {
    return null;
  }
}

// Next occurrence of a repeating reminder, keeping the same wall-clock time in its zone.
export function nextRepeat(at, repeat, timeZone = "UTC", after = at, clock = null) {
  // clock: the hour and minute it was set for (a day the clocks change can move one, only that day)
  const w = { ...wallParts(at, timeZone), ...(clock ?? {}) };
  let k = 0, t = at;
  do {
    k += repeat === "weekly" ? 7 : 1;
    t = zonedToUtc(w.y, w.mo, w.d + k, w.h, w.mi, timeZone);
    if (repeat === "weekdays") {
      const wd = wallParts(t, timeZone).wd;
      if (wd === "Sat" || wd === "Sun") continue;
    }
  } while (t <= after || (repeat === "weekdays" && ["Sat", "Sun"].includes(wallParts(t, timeZone).wd)));
  return t;
}

export function describe(t, now, timeZone = "UTC") {
  const w = wallParts(t, timeZone), n = wallParts(now, timeZone);
  const hh = w.h % 12 || 12, ap = w.h < 12 ? "am" : "pm";
  const time = `${hh}:${String(w.mi).padStart(2, "0")}${ap}`;
  const sameDay = w.y === n.y && w.mo === n.mo && w.d === n.d;
  const tomorrow = new Date(Date.UTC(n.y, n.mo, n.d + 1));
  const isTomorrow = w.y === tomorrow.getUTCFullYear() && w.mo === tomorrow.getUTCMonth() && w.d === tomorrow.getUTCDate();
  const mins = Math.round((t - now) / 60_000);
  const rel = mins < 90 ? `in ${mins} minute${mins === 1 ? "" : "s"}` : null;
  return rel ? `${rel} (${time})` : `${sameDay ? "today" : isTomorrow ? "tomorrow" : w.wd} at ${time}`;
}

function ago(ms) {
  const m = Math.round(ms / 60_000);
  return m < 90 ? `${m} minute${m === 1 ? "" : "s"}` : `${Math.round(m / 60)} hours`;
}

// The reminder line the reminder bot sends. Plain relay of what was asked; no model involved.
export function reminderLine(r, now) {
  const late = now - r.at > 3 * 60_000 ? ` (sorry, ${ago(now - r.at)} late)` : "";
  if (r.line) {
    const dm = r.dest && !/^[#&]/.test(r.dest); // private message or notice
    // In the channel the line must start with the person's nick so their client highlights it.
    const named = dm || (low(r.line).startsWith(low(r.to)) && !/[\w\-[\]\\`^{}|]/.test(r.line[r.to.length] ?? "")) ? r.line : `${r.to}: ${r.line}`;
    return `${named}${late}`;
  }
  const fromPart = low(r.from) === low(r.to) ? "" : ` from ${r.from}`;
  return r.dest && !/^[#&]/.test(r.dest)
    ? `Reminder${fromPart}: ${r.what}${late}`
    : `${r.to}: reminder${fromPart}: ${r.what}${late}`;
}

export class Reminders {
  constructor({ file, channel = "", timeZone = "UTC", send, run, now = () => Date.now(), botNick = "the helper bot",
    maxPerPerson = 3, maxDays = 7, maxLateMs = 6 * 3_600_000 } = {}) {
    this.file = file;
    this.channel = channel;
    this.tz = timeZone;
    this.now = now;
    this.botNick = botNick;
    this.send = send; // async (messages: {to,text}[]) => void
    this.run = run;   // optional: legacy `openclaw` CLI runner, only to cancel old scheduler jobs
    this.maxPerPerson = maxPerPerson;
    this.maxMs = maxDays * 86_400_000;
    this.maxLateMs = maxLateMs;
    this.sending = false;
    this.items = this.#load();
  }
  #load() {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return []; }
  }
  #save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.items, null, 1), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
  #prune() {
    const before = this.items.length;
    this.items = this.items.filter((r) => !r.sentAt || r.sentAt > this.now() - 10 * 60_000);
    if (this.items.length !== before) this.#save();
  }
  #pending() {
    return this.items.filter((r) => !r.sentAt && !r.failed);
  }
  pendingFor(nick) {
    this.#prune();
    return this.#pending().filter((r) => low(r.from) === low(nick));
  }

  // private: asked for in a private message, so its text is never read out in a channel (a list there says only when it's due)
  async create({ from, to, what, when, dm = false, via, isAdmin = false, timeZone, line, repeat, chan, private: priv = false }) {
    repeat = ["daily", "weekdays", "weekly"].includes(repeat) ? repeat : undefined;
    // via: "channel" (default), "private" (pm / msg / query / DM), or "notice" (IRC NOTICE to the person)
    via = ["private", "notice", "channel"].includes(via) ? via : dm ? "private" : "channel";
    dm = via !== "channel";
    this.items = this.#load();
    const target = to && low(to) !== "me" && low(to) !== "myself" ? String(to).trim() : from;
    if (!nickOk(target)) return { ok: false, message: "Who should I remind? That doesn't look like a nick." };
    const text = oneLine(what, 200);
    if (text.length < 2) return { ok: false, message: "Remind them of what?" };
    const tz = timeZone ? resolveZone(timeZone) : this.tz;
    if (!tz) return { ok: false, message: `I don't know the time zone "${oneLine(timeZone, 40)}". Try a city or region like "eastern", "uk" or "Europe/Berlin".` };
    let at = parseWhen(when, this.now(), tz);
    if (!at) return { ok: false, message: 'I didn\'t get the time. Try "in 20 minutes", "2h", "at 6pm" or "tomorrow at 9am".' };
    // "every weekday", first due on a weekend: Monday
    const clock = repeat ? (({ h, mi }) => ({ h, mi }))(wallParts(at, tz)) : null;
    if (repeat === "weekdays") while (["Sat", "Sun"].includes(wallParts(at, tz).wd)) at = nextRepeat(at, "daily", tz, at, clock);
    if (at < this.now() + 55_000) return { ok: false, message: "That's too soon; give me at least a minute." };
    if (at > this.now() + this.maxMs) return { ok: false, message: "I only do reminders up to a week ahead." };
    if (!dm && !(chan || this.channel))
      return { ok: false, message: "I don't know which channel to post that in. Ask for it by private message or notice, or set defaultChannel." };
    if (dm && low(target) !== low(from) && !isAdmin)
      return { ok: false, message: `I'll only send a ${via === "notice" ? "notice" : "private message"} to the person who asked for it.` };
    if (!isAdmin && this.pendingFor(from).length >= this.maxPerPerson)
      return { ok: false, message: `You already have ${this.maxPerPerson} reminders waiting. Cancel one first.` };
    let id;
    do id = String(randomInt(100, 1000)); while (this.items.some((r) => r.id === id));
    const say = oneLine(line, 300);
    this.items.push({ id, from, to: target, what: text, at, dest: dm ? target : chan || this.channel, via, tz, createdAt: this.now(), ...(repeat ? { repeat, clock } : {}), ...(priv ? { private: true } : {}),
      ...(say.length >= 5 ? { line: say } : {}) });
    this.#save();
    const zoneNote = tz === this.tz ? "" : ` ${tz.replace(/^Etc\//, "").replace(/_/g, " ")} time`;
    const every = repeat ? ` and then ${repeat === "weekdays" ? "every weekday" : repeat === "daily" ? "every day" : "every week"} until cancelled` : "";
    return { ok: true, id, message: `Reminder #${id} set${repeat ? " (repeating)" : ""}: ${this.botNick} will ${via === "notice" ? "send a notice to" : via === "private" ? "private message" : "remind"} ${low(target) === low(from) ? "you" : target} ${describe(at, this.now(), tz)}${zoneNote}${every}: ${text}` };
  }

  // Deliver everything that's due through one connection. Safe to call often.
  async tick() {
    if (this.sending || !this.send) return { sent: 0 };
    this.items = this.#load();
    const now = this.now();
    const due = this.#pending().filter((r) => r.at <= now && !(r.retryAt > now));
    if (!due.length) return { sent: 0 };
    this.sending = true;
    try {
      for (const r of due.filter((x) => x.repeat && now - x.at > this.maxLateMs)) r.at = nextRepeat(r.at, r.repeat, r.tz || this.tz, now, r.clock);
      const fresh = due.filter((r) => r.at <= now && now - r.at <= this.maxLateMs);
      for (const r of due.filter((x) => !x.repeat && !fresh.includes(x))) r.failed = "too late";
      if (fresh.length) {
        // one place at a time, so a channel that can't be reached doesn't hold up anyone else's
        const byDest = new Map();
        for (const r of fresh) { const k = `${low(r.dest || this.channel)}|${r.via === "notice"}`; if (!byDest.has(k)) byDest.set(k, []); byDest.get(k).push(r); }
        for (const list of byDest.values()) {
          try {
            await this.send(list.map((r) => ({ to: r.dest || this.channel, text: reminderLine(r, now), notice: r.via === "notice", remember: true })));
            for (const r of list) {
              if (r.repeat) { r.at = nextRepeat(r.at, r.repeat, r.tz || this.tz, now, r.clock); r.lastSentAt = this.now(); delete r.tries; delete r.retryAt; }
              else r.sentAt = this.now();
            }
          } catch (e) {
            for (const r of list) { // kept trying until it's too late to be any use (maxLateMs), then a repeating one waits for its next time
              r.tries = (r.tries ?? 0) + 1;
              r.lastError = String(e?.message ?? e).slice(0, 200);
              r.retryAt = now + Math.min(r.tries, 5) * 60_000;
            }
          }
          // saved after each place, so a restart partway through doesn't send the earlier ones again
          const sofar = new Map(list.map((r) => [r.id, r]));
          this.items = this.#load().map((r) => sofar.get(r.id) ?? r);
          this.#save();
        }
      }
      // one may have been added or cancelled while these were going out: only what was sent changes
      const done = new Map(due.map((r) => [r.id, r]));
      this.items = this.#load().map((r) => done.get(r.id) ?? r);
      this.#save();
      return { sent: fresh.filter((r) => r.sentAt || r.lastSentAt === this.now()).length, failed: due.filter((r) => r.failed).length };
    } finally {
      this.sending = false;
    }
  }

  list({ nick, all = false, inChannel = false }) {
    this.items = this.#load();
    this.#prune();
    const mine = this.#pending().filter((r) => all || low(r.from) === low(nick) || low(r.to) === low(nick));
    if (!mine.length) return { ok: true, message: all ? "No reminders pending." : `${nick} has no reminders pending.` };
    return { ok: true, message: mine.map((r) => `#${r.id} for ${r.to} ${describe(r.at, this.now(), r.tz || this.tz)}${r.repeat ? ` (${r.repeat})` : ""}: ${inChannel && r.private ? "(private: ask me in a private message to see it)" : r.what} (set by ${r.from})`).join(" | ") };
  }

  async cancel({ nick, id, isAdmin = false, inChannel = false }) {
    this.items = this.#load();
    const r = this.#pending().find((x) => x.id === String(id ?? "").replace(/^#/, ""));
    if (!r) return { ok: false, message: `No pending reminder #${id}.` };
    if (!isAdmin && low(r.from) !== low(nick) && low(r.to) !== low(nick))
      return { ok: false, message: "Only whoever set it, whoever it's for, or an owner can cancel that one." };
    if (r.jobId && this.run) await this.run(["automations", "rm", r.jobId, "--json"]).catch(() => {});
    this.items = this.items.filter((x) => x !== r);
    this.#save();
    return { ok: true, message: `Cancelled reminder #${r.id}${r.private && inChannel ? "" : ` (${r.what})`}.` };
  }
  // Privacy: drop reminders set by or for a nick.
  forgetNick(nick) {
    this.items = this.#load();
    const before = this.items.length;
    this.items = this.items.filter((r) => low(r.from) !== low(nick) && low(r.to) !== low(nick));
    this.#save();
    return before - this.items.length ? `${before - this.items.length} reminders` : "";
  }
}
