// Birthdays: people set their own (owners can set anyone's), and the reminder bot greets them
// in the channel at 9am in their own time zone on the day.
import { SharedJson } from "./sharedjson.js";
import { randomInt } from "node:crypto";
import { resolveZone } from "./reminders.js";

const low = (s) => String(s ?? "").toLowerCase();
const nickOk = (s) => /^[A-Za-z_\[\]\\`^{}|][\w\-\[\]\\`^{}|]{0,31}$/.test(String(s ?? ""));
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const GREETINGS = [
  "Happy birthday, {n}! Another lap around the sun, and you didn't even get lost.",
  "{n}: happy birthday! The channel officially owes you cake.",
  "It's {n}'s birthday! Everybody be nice to them today. Tomorrow, normal service resumes.",
  "Happy birthday, {n}! May your coffee be strong and your notifications few.",
  "{n}, happy birthday! You don't look a day over your last birthday.",
  "Hey everyone, it's {n}'s birthday! Throw some confetti, quietly, for the screen readers.",
];

export function parseDate(s) {
  const t = low(s).trim().replace(/(\d)(st|nd|rd|th)\b/, "$1").replace(/,/g, " ")
    .replace(/(\d)([a-z])/g, "$1 $2").replace(/([a-z])(\d)/g, "$1 $2").replace(/\s+/g, " "); // "22march", "march22"
  let m, d, y;
  let r;
  if ((r = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = t.match(/^([a-z]+) (\d{1,2})(?: (\d{4}))?$/))) { m = MONTHS.findIndex((x) => x.startsWith(r[1].slice(0, 3))) + 1; d = Number(r[2]); y = r[3] && Number(r[3]); }
  else if ((r = t.match(/^(\d{1,2}) (?:of )?([a-z]+)(?: (\d{4}))?$/))) { m = MONTHS.findIndex((x) => x.startsWith(r[2].slice(0, 3))) + 1; d = Number(r[1]); y = r[3] && Number(r[3]); }
  else if ((r = t.match(/^(\d{1,2})\/(\d{1,2})$/))) [m, d] = [Number(r[1]), Number(r[2])];
  if (!m || m < 1 || m > 12 || !d || d < 1 || d > DAYS_IN[m - 1]) return null;
  return { month: m, day: d, year: y && y > 1900 && y < 2100 ? y : undefined };
}

export class Birthdays {
  constructor({ file, defaultZone = "UTC", defaultChan = "", now = () => Date.now(), rand = randomInt, hour = 9, zoneFor = () => "" } = {}) {
    this.file = file;
    this.tz = defaultZone;
    this.chan = defaultChan;
    this.now = now;
    this.rand = rand;
    this.hour = hour;
    this.zoneFor = zoneFor; // their saved zone, if they have one (it may be newer than the birthday)
    this.trying = new Map(); // nick -> when a greeting was last handed out, until greeted() says it went
    this.store = new SharedJson(file, () => ({}));
  }
  get data() { return this.store.get(); }
  #save() { this.store.save(); }
  set({ nick, date, by, isAdmin = false, timeZone, chan }) {
    const who = String(nick || by).trim();
    if (!nickOk(who)) return { ok: false, message: "That doesn't look like a nick." };
    if (low(who) !== low(by) && !isAdmin) return { ok: false, message: "People set their own birthdays; owners can set anyone's." };
    const p = parseDate(date);
    if (!p) return { ok: false, message: 'I didn\'t get the date. Try "March 14" or "14 March".' };
    const tz = timeZone ? resolveZone(timeZone) : this.data[low(who)]?.tz || this.tz;
    if (!tz) return { ok: false, message: `I don't know the time zone "${timeZone}".` };
    this.data[low(who)] = { nick: who, month: p.month, day: p.day, tz, chan: chan || this.data[low(who)]?.chan || this.chan, setBy: by,
      ...(this.data[low(who)]?.greeted ? { greeted: this.data[low(who)].greeted } : {}) };
    this.#save();
    return { ok: true, message: `Got it: ${who}'s birthday is ${MONTHS[p.month - 1][0].toUpperCase() + MONTHS[p.month - 1].slice(1)} ${p.day}. I'll make a fuss on the day, once they're around (from 9am their time).` };
  }
  forget({ nick, by, isAdmin = false }) {
    const who = String(nick || by);
    if (low(who) !== low(by) && !isAdmin) return { ok: false, message: "Only they or an owner can remove that." };
    if (!this.data[low(who)]) return { ok: false, message: `I don't have a birthday for ${who}.` };
    delete this.data[low(who)];
    this.#save();
    return { ok: true, message: `Forgot ${who}'s birthday.` };
  }
  #localParts(tz) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric" })
      .formatToParts(new Date(this.now())).map((x) => [x.type, x.value]));
    return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24 };
  }
  upcoming({ days = 30 } = {}) {
    const today = this.#localParts(this.tz);
    const base = Date.UTC(today.y, today.m - 1, today.d);
    const list = Object.values(this.data).map((b) => {
      let t = Date.UTC(today.y, b.month - 1, b.day);
      if (t < base) t = Date.UTC(today.y + 1, b.month - 1, b.day);
      return { ...b, inDays: Math.round((t - base) / 86_400_000) };
    }).filter((b) => b.inDays <= days).sort((a, b) => a.inDays - b.inDays);
    if (!list.length) return { ok: true, message: `No birthdays in the next ${days} days.` };
    return { ok: true, message: "Coming up: " + list.map((b) => `${b.nick} ${b.inDays === 0 ? "today" : b.inDays === 1 ? "tomorrow" : `in ${b.inDays} days`} (${MONTHS[b.month - 1].slice(0, 3)} ${b.day})`).join(", ") + "." };
  }
  get(nick) {
    const b = this.data[low(nick)];
    return b ? { ok: true, message: `${b.nick}'s birthday is ${MONTHS[b.month - 1][0].toUpperCase() + MONTHS[b.month - 1].slice(1)} ${b.day}.` } : { ok: false, message: `I don't know ${nick}'s birthday.` };
  }
  // Birthdays to greet now (9am or later on the day, local to each person), once per year.
  // ready(b) can hold a greeting back (until they've been around that day); it's kept for later.
  due(ready = () => true) {
    const out = [];
    for (const b of Object.values(this.data)) {
      const l = this.#localParts(this.zoneFor(b.nick) || b.tz || this.tz);
      const isDay = l.m === b.month && (l.d === b.day || (b.month === 2 && b.day === 29 && l.d === 28 && !((l.y % 4 === 0 && l.y % 100) || l.y % 400 === 0)));
      if (isDay && l.h >= this.hour && b.greeted !== l.y && !(this.now() - this.trying.get(low(b.nick)) < 10 * 60_000) && ready({ chan: b.chan || this.chan, nick: b.nick })) {
        this.trying.set(low(b.nick), this.now());
        out.push({ year: l.y, chan: b.chan || this.chan, nick: b.nick, text: GREETINGS[this.rand(0, GREETINGS.length)].replace("{n}", b.nick) });
      }
    }
    return out;
  }
  // it went out: not again this year (one that didn't is tried again in 10 minutes)
  greeted({ nick, year }) {
    const b = this.data[low(nick)];
    if (b) { b.greeted = year; this.#save(); }
  }
  // Privacy: drop a nick's birthday.
  forgetNick(nick) {
    if (!this.data[low(nick)]) return "";
    delete this.data[low(nick)];
    this.#save();
    return "birthday";
  }
}
