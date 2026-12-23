// Channel memory for an IRC bot: a nick-aware log of channel lines plus classic IRC extras
// (seen, search, tell, quotes, karma). Everything is plain JSON/JSONL under one data dir.
import fs from "node:fs";
import path from "node:path";
import { SharedJson } from "./sharedjson.js";

const DAY = 86_400_000;
const low = (s) => String(s ?? "").toLowerCase();
const oneLine = (s, max = 400) =>
  String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
const nickOk = (s) => /^[A-Za-z_\[\]\\`^{}|][\w\-\[\]\\`^{}|]{0,31}$/.test(String(s ?? ""));

// Links in a line, and a key that treats the many forms of one YouTube video as one link.
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/gi;
export const urlsIn = (text) => {
  const t = String(text ?? "");
  return [...t.matchAll(URL_RE)].map((m) => {
    const u = m[0]; // ".../Mercury_(planet)": a closing bracket the address itself opened belongs to it
    return t[m.index + u.length] === ")" && u.split("(").length > u.split(")").length ? `${u})` : u;
  });
};
export function linkKey(url) {
  const yt = String(url).match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([\w-]{11})/i);
  if (yt) return `youtube:${yt[1]}`;
  // only the site's name ignores case (bit.ly/3AbC isn't bit.ly/3aBc), and "#/room" or "#!page" is part of the address
  return String(url).replace(/#(?![/!]).*$/, "").replace(/\/+$/, "").replace(/^[a-z]+:\/\/[^/?#]+/i, (m) => m.toLowerCase());
}

export function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return "just now";
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

// Lines that don't show someone is around to receive waiting messages: away/back messages a
// client posts by itself ("is away: dinner", "is back (gone 00:20:13)", "[auto-away]") and short
// "I'm leaving" lines ("afk", "brb", "gotta go", "night all"). Messages stay waiting for their next
// real line. A person typing "back" or "back at the computer" themselves is around, so that counts.
const AUTO_AWAY_RE = new RegExp([
  String.raw`^\W*(?:\S+\s+)?(?:is|has (?:gone|been set))\s+(?:now\s+)?(?:away|afk|auto-?away|gone)\b`,
  String.raw`^\W*(?:\S+\s+)?is\s+back\b.*(?:\bgone\b|\baway\b|\d+:\d\d|\d+\s*(?:m|min|mins|minutes|h|hrs|hours|s|secs|seconds)\b)`,
  String.raw`\bauto-?(?:away|back)\b`,
  String.raw`^\W*\[(?:away|back|afk)\]`,
  String.raw`^\W*(?:away|afk|gone)\s*(?::|-|\(|reason\b|since\b|for\s+\d)`,
  String.raw`\b(?:set|marked|now)\s+(?:as\s+)?away\b`,
].join("|"), "i");
// Clear "leaving" phrases: they count at the start of a short line ("afk for a bit, will bbl").
const LEAVING_RE = new RegExp(String.raw`^\W*(?:(?:ok(?:ay)?|well|anyway|alright|right)[,.!\s]+)?(?:i'?m\s+|i\s+am\s+|i\s+)?(?:` + [
  String.raw`afk|brb|bbl|bbiab|bbs|be\s+right\s+back|be\s+back\s+(?:later|soon|in\b)`,
  String.raw`g(?:tg|2g)|got(?:ta|s)?\s+(?:to\s+)?(?:go|run|afk|head\s+out)|(?:have|need)\s+to\s+(?:go|run)(?=\s*(?:[.,!;]|$|now\b|for\s+(?:a|now)\b))`,
  String.raw`(?:heading|going|off)\s+(?:out|off|to\s+(?:bed|sleep|work|eat|dinner|lunch|the\s+store))`,
  String.raw`stepping\s+(?:out|away)|away\s+for\s+a\s+(?:bit|while|few)|(?:going|gone)\s+afk`,
].join("|") + String.raw`)(?:\W|$)`, "i");
// Goodbyes that also start ordinary sentences ("later today...", "night shift"): only the whole line.
const BYE_RE = /^\W*(?:(?:good\s*)?night|g'?nite?|gn|nini|later|laters|cya|see\s+(?:ya|you)(?:\s+later)?|bye(?:\s*bye)?)(?:\s+(?:all|everyone|folks|y'?all|guys|chat|peeps|people|[\w|^`[\]{}-]{2,32}))?\W*$/i;
export function notReallyAround(text) {
  const t = oneLine(String(text ?? "").replace(/^\u0001ACTION\s+|\u0001$/g, "").replace(/^\/me\s+/i, ""), 200);
  if (AUTO_AWAY_RE.test(t)) return true;
  return t.length <= 80 && (LEAVING_RE.test(t) || BYE_RE.test(t));
}

export class ChannelLog {
  constructor({ dir, logDays = 30, maxLines = 60_000, timeZone, now = () => Date.now() } = {}) {
    this.dir = dir;
    this.logDays = logDays;
    this.maxLines = maxLines;
    this.now = now;
    this.fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
    });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.logFile = path.join(dir, "channel-log.jsonl");
    this.lines = this.#loadLines();
    this.stores = Object.fromEntries([["quotes.json", () => ({ next: 1, items: [] })], ["karma.json", () => ({})], ["tells.json", () => []], ["link-titles.json", () => ({})]]
      .map(([f, empty]) => [f, new SharedJson(path.join(dir, f), empty)]));
    this.karmaRecent = new Map();
    this.prune();
  }

  // ---------- storage ----------
  get quotes() { return this.stores["quotes.json"].get(); }
  get karma() { return this.stores["karma.json"].get(); }
  get tells() { return this.stores["tells.json"].get(); }
  set tells(v) { this.stores["tells.json"].set(v); }
  get titles() { return this.stores["link-titles.json"].get(); }
  #loadLines() {
    let raw = "";
    try { raw = fs.readFileSync(this.logFile, "utf8"); } catch { return []; }
    const out = [];
    for (const l of raw.split("\n")) {
      if (!l) continue;
      try {
        const e = JSON.parse(l);
        if (e && typeof e.t === "number" && e.nick && typeof e.text === "string") out.push(e);
      } catch { /* skip a torn line */ }
    }
    return out;
  }
  #saveJson(name) { this.stores[name].save(); }
  // what's on disk is the whole log: another copy of the plugin may have added lines this one never saw
  #reread() {
    const lines = this.#loadLines();
    if (lines.length >= this.lines.length) this.lines = lines;
  }
  prune() {
    const cutoff = this.now() - this.logDays * DAY;
    const stale = Object.keys(this.titles).filter((k) => this.titles[k].t < cutoff);
    if (stale.length) { for (const k of stale) delete this.titles[k]; this.#saveJson("link-titles.json"); }
    this.#reread();
    const before = this.lines.length;
    this.lines = this.lines.filter((e) => e.t >= cutoff).slice(-this.maxLines);
    if (this.lines.length !== before || !fs.existsSync(this.logFile)) {
      const tmp = `${this.logFile}.tmp`;
      fs.writeFileSync(tmp, this.lines.map((e) => JSON.stringify(e)).join("\n") + (this.lines.length ? "\n" : ""), { mode: 0o600 });
      fs.renameSync(tmp, this.logFile);
    }
  }
  stamp(t) {
    const p = Object.fromEntries(this.fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
  }

  // ---------- log ----------
  add({ chan, nick, text, t = this.now() }) {
    const e = { t, chan: String(chan || "#?"), nick: String(nick), text: oneLine(text, 500) };
    if (!e.text) return;
    this.lines.push(e);
    fs.appendFileSync(this.logFile, JSON.stringify(e) + "\n", { mode: 0o600 });
    if (this.lines.length > this.maxLines * 1.1) this.prune();
  }
  knows(nick) {
    const n = low(nick);
    for (let i = this.lines.length - 1; i >= 0; i--) if (low(this.lines[i].nick) === n) return true;
    return false;
  }
  // When they last said something (in a channel, or anywhere): a time, or null.
  lastSaidAt(nick, chan) {
    const n = low(nick);
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const e = this.lines[i];
      if (low(e.nick) === n && (!chan || low(e.chan) === low(chan))) return e.t;
    }
    return null;
  }
  // chan: one channel, a list of them, or nothing for all
  #inScope(e, chan) { return !chan || (Array.isArray(chan) ? chan : [chan]).some((c) => low(c) === low(e.chan)); }
  seen(nick, chan) {
    const n = low(nick);
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const e = this.lines[i];
      if (low(e.nick) === n && this.#inScope(e, chan))
        return { found: true, text: `${e.nick} was last seen ${ago(this.now() - e.t)} (${this.stamp(e.t)}) in ${e.chan} saying: ${e.text}` };
    }
    return { found: false, text: `I haven't seen ${nick} say anything in the last ${this.logDays} days.` };
  }
  // Counts every match in the window (so "how many times" has a real answer) but only shows the
  // newest `limit` lines. Words match anywhere in a word, so "peesh" also finds "peeshcat"; a
  // trailing * is accepted and ignored.
  search({ nick, query, days, chan, limit = 15 } = {}) {
    const n = nick ? low(nick) : null;
    const words = low(query).split(/\s+/).map((w) => w.replace(/^\*+|\*+$/g, "")).filter(Boolean);
    const show = Math.max(1, Math.min(Math.floor(Number(limit)) || 15, 30));
    const span = Math.min(Number(days) || this.logDays, this.logDays);
    const cutoff = this.now() - span * DAY;
    const hits = [];
    let count = 0, mentions = 0;
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const e = this.lines[i];
      if (e.t < cutoff) break;
      if (n && low(e.nick) !== n) continue;
      if (!this.#inScope(e, chan)) continue;
      const tl = low(e.text);
      if (words.length && !words.every((w) => tl.includes(w))) continue;
      count++;
      if (words.length === 1) mentions += tl.split(words[0]).length - 1;
      if (hits.length < show) hits.push(e);
    }
    const first = this.lines.find((e) => !chan || low(e.chan) === low(chan));
    const since = first && first.t > cutoff
      ? `since ${this.stamp(first.t)}, when the log starts`
      : `in the last ${span} day${span === 1 ? "" : "s"}`;
    if (!count) return { count: 0, mentions: 0, text: `No matching lines in the log (${since}).` };
    const times = words.length === 1 && mentions !== count ? ` (${mentions} times "${words[0]}" in all)` : "";
    const head = `${count} matching line${count === 1 ? "" : "s"}${times} ${since}` +
      (count > hits.length ? `; showing the newest ${hits.length}.` : ".");
    return {
      count,
      mentions,
      text: head + "\n" + hits.reverse().map((e) => `[${this.stamp(e.t)}] <${e.nick}> ${e.text}`).join("\n"),
    };
  }

  // What someone has talked about: a spread of their real lines over the whole log (not just the
  // newest), with what others said to or about them. For "tell me about X" and "who am I".
  about({ nick, chan, maxLines = 60, maxChars = 7_000, otherLines = 10 } = {}) {
    const n = low(nick);
    if (!n) return { found: false, text: "Whose lines? Give me a nick." };
    const mine = this.lines.filter((e) => low(e.nick) === n && this.#inScope(e, chan));
    if (!mine.length) return { found: false, text: `I haven't seen ${nick} say anything in the last ${this.logDays} days.` };
    const seenText = new Set();
    const real = mine.filter((e) => {
      const t = String(e.text ?? "").trim();
      const key = low(t).replace(/\W+/g, " ").trim();
      if (!key || seenText.has(key)) return false;
      seenText.add(key);
      if (/^[`/!]/.test(t)) return false; // commands
      return /https?:\/\//.test(t) || (key.replace(/[^a-z0-9]/g, "").length >= 10 && key.split(" ").length >= 3);
    });
    const spread = (arr, k) => (arr.length <= k ? arr : Array.from({ length: k }, (_, i) => arr[Math.round((i * (arr.length - 1)) / (k - 1))]));
    const name = mine.at(-1).nick;
    const days = new Set(mine.map((e) => this.stamp(e.t).slice(0, 10))).size;
    const head = `${name}: ${mine.length} lines on ${days} day${days === 1 ? "" : "s"} (first ${this.stamp(mine[0].t)}, last ${this.stamp(mine.at(-1).t)})` +
      (real.length < mine.length ? `, ${real.length} with real content` : "") + ".";
    const nameRe = new RegExp(`(?<![\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
    const others = spread(this.lines.filter((e) => low(e.nick) !== n && this.#inScope(e, chan) && nameRe.test(e.text)), otherLines);
    const fmt = (e) => `[${this.stamp(e.t)}] <${e.nick}> ${e.text}`;
    let body = spread(real, maxLines).map(fmt);
    while (body.join("\n").length > maxChars && body.length > 10) body = spread(body, Math.floor(body.length * 0.8));
    const parts = [head, real.length ? `What they said (a spread across the log, oldest first):\n${body.join("\n")}` : "Nothing longer than a few words."];
    if (others.length) parts.push(`What others said to or about them:\n${others.map(fmt).join("\n")}`);
    parts.push("Describe them only from these lines and what you've been told to remember. Don't guess who or what a name refers to, or about pets, jobs or places they didn't mention.");
    return { found: true, count: mine.length, text: parts.join("\n\n") };
  }

  // Lines since the asker was last around (their previous line before a 20-minute gap), or the
  // last `hours` hours. Returned for the model to summarize.
  catchup({ nick, hours, chan, style = "tabloid", maxLines = 250, maxChars = 14_000 } = {}) {
    const now = this.now();
    let since;
    let why;
    if (Number(hours) > 0) {
      since = now - Math.min(Number(hours), 48) * 3_600_000;
      why = `the last ${Math.min(Number(hours), 48)} hours`;
    } else {
      const n = low(nick);
      const mine = this.lines.filter((e) => low(e.nick) === n && (!chan || low(e.chan) === low(chan))).map((e) => e.t);
      // walk back from the newest of their lines until a gap of 20+ minutes: that's when they left
      let i = mine.length - 1;
      while (i > 0 && mine[i] - mine[i - 1] < 20 * 60_000) i--;
      const left = i > 0 ? mine[i - 1] : null;
      if (left && now - left < 24 * 3_600_000) {
        since = left;
        why = `since ${nick} was last around (${ago(now - left)})`;
      } else {
        since = now - 3 * 3_600_000;
        why = "the last 3 hours";
      }
    }
    let picked = this.lines.filter((e) => e.t > since && e.t <= now && (!chan || low(e.chan) === low(chan)));
    const total = picked.length;
    if (picked.length > maxLines) picked = picked.slice(-maxLines);
    // the asker's own lines are marked, so a summary for them says "you" only for what they did
    const me = low(nick);
    let text = picked.map((e) => `[${this.stamp(e.t).slice(11)}] <${e.nick}>${me && low(e.nick) === me ? " (the asker)" : ""} ${e.text}`).join("\n");
    if (text.length > maxChars) text = text.slice(text.length - maxChars).replace(/^[^\n]*\n/, "");
    if (!total) return { count: 0, text: `Nothing was said in ${why}.` };
    const all = this.lines.filter((e) => e.t > since && e.t <= now && (!chan || low(e.chan) === low(chan)));
    const tabloid = style !== "plain";
    return {
      count: total,
      text: `${total} lines from ${why}${total > picked.length ? ` (showing the last ${picked.length})` : ""}. ` +
        (tabloid
          ? `Tell it as a trashy tabloid: one SCREAMING ALL-CAPS headline about the juiciest thing that happened, then the stories by topic as breathless "exclusives" ` +
            `(shocking, scandalous, sources say), then end on this, word for word: "${this.#numbers(all)}". The drama is in the telling only: every event, quote and name must be real, from these lines. ` +
            `Keep it short, a few IRC lines at most. If they asked for a plain or serious summary, skip the tabloid and just summarize by topic. `
          : "Summarize the conversations briefly, by topic, naming who said what. ") +
        `This is for ${nick || "the asker"}: say "you" only for lines marked (the asker); ` +
        "everyone else is named, even when you answered them (your answer goes to whoever asked just before it). If you can't tell who did something, don't guess.\n" + text,
    };
  }

  // the tabloid's "by the numbers": who talked most, swears, laughs
  #numbers(lines) {
    const by = new Map();
    let cuss = 0, laughs = 0;
    for (const e of lines) {
      by.set(e.nick, (by.get(e.nick) ?? 0) + 1);
      cuss += (String(e.text).match(/\b(?:fuck\w*|shit\w*|damn\w*|bitch\w*|ass(?:hole)?s?|bastard\w*|crap\w*|piss\w*|dick\w*|cock\w*|cunt\w*|bullshit)\b/gi) ?? []).length;
      laughs += (String(e.text).match(/\b(?:lol+|lmao+|rofl|haha\w*|hehe\w*|lmfao)\b/gi) ?? []).length;
    }
    const top = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, c]) => `${n} ${c}`).join(", ");
    return `BY THE NUMBERS: ${lines.length} lines (most: ${top}), ${cuss} swears, ${laughs} laughs`;
  }

  // ---------- stats ----------
  stats({ chan, days = 7, nick, botNick, hourZone } = {}) {
    const d = Math.min(Math.max(Number(days) || 7, 1), this.logDays);
    const since = this.now() - d * DAY;
    const lines = this.lines.filter((e) => e.t >= since && (!chan || low(e.chan) === low(chan)));
    const humans = lines.filter((e) => low(e.nick) !== low(botNick));
    if (!humans.length) return { text: `Nothing said in the last ${d} days.` };
    const hourFmt = new Intl.DateTimeFormat("en-US", { timeZone: hourZone, hour: "numeric", hourCycle: "h23" });
    const hourOf = (t) => Number(hourFmt.format(new Date(t)));
    const STOP = new Set("the a an and or but to of in on at for with is are was were be been it its this that i you he she we they me my your our their just so not no yes do does did have has had what when where who how why can could would should will im its dont thats lol yeah ok okay oh like get got go going one all if then than there here about from up out as by an".split(" "));
    const nicks = new Set(this.lines.map((e) => low(e.nick)));
    const wordsOf = (arr) => {
      const m = new Map();
      for (const e of arr) for (const w of low(e.text).replace(/https?:\/\/\S+/g, " ").match(/[a-z][a-z']{2,}/g) ?? []) {
        if (STOP.has(w) || nicks.has(w)) continue;
        m.set(w, (m.get(w) ?? 0) + 1);
      }
      return [...m].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([w, c]) => `${w} (${c})`).join(", ");
    };
    const busiest = (arr) => {
      const h = Array(24).fill(0);
      for (const e of arr) h[hourOf(e.t)]++;
      const top = h.indexOf(Math.max(...h));
      return `${top % 12 || 12}${top < 12 ? "am" : "pm"}`;
    };
    if (nick) {
      const mine = humans.filter((e) => low(e.nick) === low(nick));
      if (!mine.length) return { text: `${nick} hasn't said anything in the last ${d} days.` };
      const words = mine.reduce((a, e) => a + (e.text.match(/\S+/g)?.length ?? 0), 0);
      const rank = [...humans.reduce((m, e) => m.set(low(e.nick), (m.get(low(e.nick)) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1]).findIndex(([n]) => n === low(nick)) + 1;
      return { text: `${nick} in the last ${d} days: ${mine.length} lines, ${words} words, number ${rank} talker, most active around ${busiest(mine)}, favourite words: ${wordsOf(mine) || "none"}.` };
    }
    const counts = [...humans.reduce((m, e) => m.set(e.nick, (m.get(e.nick) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1]);
    return {
      text: `Last ${d} days: ${humans.length} lines from ${counts.length} people. Top talkers: ${counts.slice(0, 5).map(([n, c]) => `${n} ${c}`).join(", ")}. ` +
        `Busiest around ${busiest(humans)}. Top words: ${wordsOf(humans) || "none"}.`,
    };
  }

  // Privacy: drop everything about a nick (their lines, karma, quotes by them, waiting messages).
  // ---------- links ----------
  // Remember what a link is (from a plugin that looked it up), so link history can show titles.
  setTitle(url, title) {
    const t = oneLine(title, 200);
    if (!url || !t) return;
    this.titles[linkKey(url)] = { title: t, t: this.now() };
    this.#saveJson("link-titles.json");
  }
  titleOf(url) { const k = linkKey(url), t = this.titles; return (t[k] ?? t[k.toLowerCase()])?.title ?? ""; }
  // Links people shared, newest first, one entry per link (the latest share).
  links({ nick, query, days, chan, limit = 10, skipNicks = [] } = {}) {
    const n = nick ? low(nick) : null;
    const skip = new Set(skipNicks.map(low));
    const words = low(query).split(/\s+/).filter(Boolean);
    const cutoff = this.now() - Math.min(Number(days) || this.logDays, this.logDays) * DAY;
    const hits = [], seen = new Set();
    for (let i = this.lines.length - 1; i >= 0 && hits.length < Math.min(Number(limit) || 10, 25); i--) {
      const e = this.lines[i];
      if (e.t < cutoff) break;
      if ((n && low(e.nick) !== n) || skip.has(low(e.nick)) || !this.#inScope(e, chan)) continue;
      for (const url of urlsIn(e.text)) {
        const key = linkKey(url);
        if (seen.has(key)) continue;
        const title = this.titleOf(url);
        const hay = low(`${url} ${title} ${e.text}`);
        if (words.length && !words.every((w) => hay.includes(w))) continue;
        seen.add(key);
        hits.push({ ...e, url, title });
      }
    }
    if (!hits.length) return { count: 0, text: `No matching links in the last ${Math.min(Number(days) || this.logDays, this.logDays)} days.` };
    return { count: hits.length, text: this.#linkLines(hits) };
  }
  #linkLines(hits) {
    return hits.map((h) => `${this.stamp(h.t)} ${h.nick} in ${h.chan}: ${h.url}${h.title ? ` (${h.title})` : ""}`).join("\n");
  }

  // Every link shared (latest share of each), for ranking by meaning.
  allLinks({ nick, days, chan, skipNicks = [] } = {}) {
    const n = nick ? low(nick) : null;
    const skip = new Set(skipNicks.map(low));
    const cutoff = this.now() - Math.min(Number(days) || this.logDays, this.logDays) * DAY;
    const hits = [], seen = new Set();
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const e = this.lines[i];
      if (e.t < cutoff) break;
      if ((n && low(e.nick) !== n) || skip.has(low(e.nick)) || !this.#inScope(e, chan)) continue;
      for (const url of urlsIn(e.text)) {
        const key = linkKey(url);
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({ ...e, key, url, title: this.titleOf(url) });
      }
    }
    return hits;
  }

  // links() by meaning as well as words: a ranker ({ rank(query, links) }) orders every link by
  // similarity; links that also contain all the words get a lift. Without a ranker, or if it
  // fails, this is plain links().
  // lookupTitle(url) -> title, optional: fills in titles of links nobody looked up yet (a few per
  // search, each tried once) so they can be found by what they are, not just the words around them.
  async linksByMeaning({ query, ranker, limit = 10, lookupTitle, ...rest } = {}) {
    const q = oneLine(query, 200);
    if (!q || !ranker) return this.links({ query, limit, ...rest });
    if (typeof lookupTitle === "function") {
      this.titleTried ??= new Set();
      const todo = this.allLinks(rest).filter((h) => !h.title && !this.titleTried.has(h.key)).slice(0, 12);
      await Promise.all(todo.map(async (h) => {
        this.titleTried.add(h.key);
        const t = await Promise.race([Promise.resolve().then(() => lookupTitle(h.url)).catch(() => ""), new Promise((r) => setTimeout(() => r(""), 6000))]);
        if (t) this.setTitle(h.url, t);
      }));
    }
    const all = this.allLinks(rest);
    const ranked = all.length ? await ranker.rank(q, all).catch(() => null) : [];
    if (!ranked) return this.links({ query, limit, ...rest });
    const words = low(q).split(/\s+/).filter(Boolean);
    const min = ranker.minScore ?? 0.45;
    const hits = ranked.map((h) => ({ ...h, score: h.score + (words.every((w) => low(`${h.url} ${h.title} ${h.text}`).includes(w)) ? 0.15 : 0) }))
      .filter((h) => h.score >= min).sort((a, b) => b.score - a.score).slice(0, Math.min(Number(limit) || 10, 25));
    if (!hits.length) return { count: 0, text: `No links in the last ${Math.min(Number(rest.days) || this.logDays, this.logDays)} days match "${q}".` };
    return { count: hits.length, text: `Best matches first:\n${this.#linkLines(hits)}` };
  }
  linkKeys() { return new Set(this.allLinks().map((h) => h.key)); }

  forgetNick(nick) {
    const n = low(nick);
    this.#reread();
    const before = this.lines.length;
    this.lines = this.lines.filter((e) => low(e.nick) !== n);
    const lines = before - this.lines.length;
    const tmp = `${this.logFile}.tmp`;
    fs.writeFileSync(tmp, this.lines.map((e) => JSON.stringify(e)).join("\n") + (this.lines.length ? "\n" : ""), { mode: 0o600 });
    fs.renameSync(tmp, this.logFile);
    const links = this.linkKeys();
    for (const t of Object.keys(this.titles)) if (!links.has(t)) delete this.titles[t]; // titles of links only they shared
    this.#saveJson("link-titles.json");
    const k = this.karma[n] ? 1 : 0;
    delete this.karma[n];
    const q0 = this.quotes.items.length;
    this.quotes.items = this.quotes.items.filter((q) => low(q.nick) !== n);
    const t0 = this.tells.length;
    this.tells = this.tells.filter((x) => low(x.to) !== n && low(x.from) !== n);
    this.#saveJson("karma.json");
    this.#saveJson("quotes.json");
    this.#saveJson("tells.json");
    return `${lines} log lines, ${q0 - this.quotes.items.length} quotes, ${t0 - this.tells.length} waiting messages${k ? ", karma" : ""}`;
  }

  // ---------- tell ----------
  addTell({ from, to, message, dm = false }) {
    const msg = oneLine(message, 300);
    if (!nickOk(to)) return { ok: false, message: "That doesn't look like an IRC nick." };
    if (msg.length < 2) return { ok: false, message: "The message is empty." };
    const mine = this.tells.filter((x) => low(x.to) === low(to));
    if (mine.length >= 10) return { ok: false, message: `${to} already has 10 messages waiting.` };
    if (mine.filter((x) => low(x.from) === low(from)).length >= 3)
      return { ok: false, message: `You already have 3 messages waiting for ${to}.` };
    this.tells.push({ to, from, msg, t: this.now() });
    this.#saveJson("tells.json");
    return { ok: true, message: dm ? `Saved. I'll pass it to ${to} next time they speak in the channel, where everyone can see it, with ${from}'s name on it.` : `Saved. I'll pass it to ${to} next time they speak.` };
  }
  hasTells(nick) {
    return this.tells.some((x) => low(x.to) === low(nick));
  }
  // what's waiting for someone, still kept: dropTells takes it away once it has really been passed on
  peekTells(nick) {
    return this.tells.filter((x) => low(x.to) === low(nick)).map((x) => ({ ...x, when: ago(this.now() - x.t) }));
  }
  dropTells(list) {
    const same = (a, b) => a.t === b.t && low(a.to) === low(b.to) && low(a.from) === low(b.from) && a.msg === b.msg;
    this.tells = this.tells.filter((x) => !list.some((y) => same(x, y)));
    this.#saveJson("tells.json");
  }
  takeTells(nick) {
    const mine = this.peekTells(nick);
    if (mine.length) this.dropTells(mine);
    return mine;
  }

  // ---------- quotes ----------
  addQuote({ nick, words, addedBy, chan }) {
    const n = low(nick);
    const w = low(oneLine(words, 200));
    if (w.length < 3) return { ok: false, message: "Give a few words from the line to quote." };
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const e = this.lines[i];
      if (low(e.nick) === n && this.#inScope(e, chan) && low(e.text).includes(w)) {
        if (this.quotes.items.some((q) => low(q.nick) === n && q.text === e.text))
          return { ok: true, message: "That one's already in the quote book." };
        const q = { id: this.quotes.next++, nick: e.nick, text: e.text, t: e.t, by: addedBy, ...(e.chan ? { chan: e.chan } : {}) };
        this.quotes.items.push(q);
        this.#saveJson("quotes.json");
        return { ok: true, message: `Quote #${q.id} saved: <${q.nick}> ${q.text}` };
      }
    }
    return { ok: false, message: `I can't find ${nick} saying that in the log, so I can't quote it.` };
  }
  quote({ nick, query, id, chan } = {}) {
    let pool = this.quotes.items.filter((q) => !q.chan || this.#inScope(q, chan)); // (older ones don't say where)
    if (id) pool = pool.filter((q) => q.id === Number(id));
    if (nick) pool = pool.filter((q) => low(q.nick) === low(nick));
    if (query) pool = pool.filter((q) => low(q.text).includes(low(query)));
    if (!pool.length) return { ok: false, message: "No quotes match that." };
    const q = pool[Math.floor(Math.random() * pool.length)];
    return { ok: true, message: `Quote #${q.id} (${this.stamp(q.t).slice(0, 10)}): <${q.nick}> ${q.text}` };
  }
  deleteQuote(id) {
    const before = this.quotes.items.length;
    this.quotes.items = this.quotes.items.filter((q) => q.id !== Number(id));
    if (this.quotes.items.length === before) return { ok: false, message: `No quote #${id}.` };
    this.#saveJson("quotes.json");
    return { ok: true, message: `Deleted quote #${id}.` };
  }

  // ---------- karma ----------
  // Returns a list of {target, delta} applied for a line, e.g. "dave++ thanks".
  karmaFromLine({ giver, text, botNick }) {
    const applied = [];
    const re = /(?:^|\s)([A-Za-z_\[\]\\`^{}|][\w\-\[\]\\`^{}|]{0,31})(\+\+|--)(?=\s|$|[.,!?])/g;
    let m;
    while ((m = re.exec(String(text ?? ""))) && applied.length < 3) {
      const target = m[1];
      if (low(target) === low(giver)) continue;
      if (low(target) !== low(botNick) && !this.knows(target)) continue;
      const key = `${low(giver)}>${low(target)}`;
      const last = this.karmaRecent.get(key) ?? 0;
      if (this.now() - last < 300_000) continue;
      this.karmaRecent.set(key, this.now());
      const delta = m[2] === "++" ? 1 : -1;
      const k = low(target);
      this.karma[k] = { nick: target, score: (this.karma[k]?.score ?? 0) + delta };
      applied.push({ target, delta });
    }
    if (applied.length) this.#saveJson("karma.json");
    return applied;
  }
  karmaOf(nick) {
    if (nick) {
      const k = this.karma[low(nick)];
      return `${k?.nick ?? nick} has ${k?.score ?? 0} karma.`;
    }
    const top = Object.values(this.karma).sort((a, b) => b.score - a.score).slice(0, 5);
    return top.length ? "Top karma: " + top.map((k) => `${k.nick} ${k.score}`).join(", ") : "Nobody has any karma yet.";
  }
}
