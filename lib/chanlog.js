// Channel memory for an IRC bot: a nick-aware log of channel lines plus classic IRC extras
// (seen, search, tell, quotes, karma). Everything is plain JSON/JSONL under one data dir.
import fs from "node:fs";
import path from "node:path";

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
export const urlsIn = (text) => [...String(text ?? "").matchAll(URL_RE)].map((m) => m[0]);
export function linkKey(url) {
  const yt = String(url).match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([\w-]{11})/i);
  if (yt) return `youtube:${yt[1]}`;
  return String(url).replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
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
    this.quotes = this.#loadJson("quotes.json", { next: 1, items: [] });
    this.karma = this.#loadJson("karma.json", {});
    this.tells = this.#loadJson("tells.json", []);
    this.titles = this.#loadJson("link-titles.json", {});
    this.karmaRecent = new Map();
    this.prune();
  }

  // ---------- storage ----------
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
  #loadJson(name, fallback) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")); } catch { return fallback; }
  }
  #saveJson(name, value) {
    const f = path.join(this.dir, name);
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(value, null, 1), { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
  }
  prune() {
    const cutoff = this.now() - this.logDays * DAY;
    const stale = Object.keys(this.titles).filter((k) => this.titles[k].t < cutoff);
    if (stale.length) { for (const k of stale) delete this.titles[k]; this.#saveJson("link-titles.json", this.titles); }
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
  seen(nick) {
    const n = low(nick);
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const e = this.lines[i];
      if (low(e.nick) === n)
        return { found: true, text: `${e.nick} was last seen ${ago(this.now() - e.t)} (${this.stamp(e.t)}) in ${e.chan} saying: ${e.text}` };
    }
    return { found: false, text: `I haven't seen ${nick} say anything in the last ${this.logDays} days.` };
  }
  search({ nick, query, days, chan, limit = 15 } = {}) {
    const n = nick ? low(nick) : null;
    const words = low(query).split(/\s+/).filter(Boolean);
    const cutoff = this.now() - Math.min(Number(days) || this.logDays, this.logDays) * DAY;
    const hits = [];
    for (let i = this.lines.length - 1; i >= 0 && hits.length < Math.min(limit, 30); i--) {
      const e = this.lines[i];
      if (e.t < cutoff) break;
      if (n && low(e.nick) !== n) continue;
      if (chan && low(e.chan) !== low(chan)) continue;
      const tl = low(e.text);
      if (words.length && !words.every((w) => tl.includes(w))) continue;
      hits.push(e);
    }
    if (!hits.length) return { count: 0, text: "No matching lines in the log." };
    return {
      count: hits.length,
      text: hits.reverse().map((e) => `[${this.stamp(e.t)}] <${e.nick}> ${e.text}`).join("\n"),
    };
  }

  // Lines since the asker was last around (their previous line before a 20-minute gap), or the
  // last `hours` hours. Returned for the model to summarize.
  catchup({ nick, hours, chan, maxLines = 250, maxChars = 14_000 } = {}) {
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
    let text = picked.map((e) => `[${this.stamp(e.t).slice(11)}] <${e.nick}> ${e.text}`).join("\n");
    if (text.length > maxChars) text = text.slice(text.length - maxChars).replace(/^[^\n]*\n/, "");
    if (!total) return { count: 0, text: `Nothing was said in ${why}.` };
    return {
      count: total,
      text: `${total} lines from ${why}${total > picked.length ? ` (showing the last ${picked.length})` : ""}. ` +
        "Summarize the conversations briefly, by topic, naming who said what:\n" + text,
    };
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
    this.#saveJson("link-titles.json", this.titles);
  }
  titleOf(url) { return this.titles[linkKey(url)]?.title ?? ""; }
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
      if ((n && low(e.nick) !== n) || skip.has(low(e.nick)) || (chan && low(e.chan) !== low(chan))) continue;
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
    return {
      count: hits.length,
      text: hits.map((h) => `${this.stamp(h.t)} ${h.nick} in ${h.chan}: ${h.url}${h.title ? ` (${h.title})` : ""}`).join("\n"),
    };
  }

  forgetNick(nick) {
    const n = low(nick);
    const before = this.lines.length;
    this.lines = this.lines.filter((e) => low(e.nick) !== n);
    const lines = before - this.lines.length;
    const tmp = `${this.logFile}.tmp`;
    fs.writeFileSync(tmp, this.lines.map((e) => JSON.stringify(e)).join("\n") + (this.lines.length ? "\n" : ""), { mode: 0o600 });
    fs.renameSync(tmp, this.logFile);
    const k = this.karma[n] ? 1 : 0;
    delete this.karma[n];
    const q0 = this.quotes.items.length;
    this.quotes.items = this.quotes.items.filter((q) => low(q.nick) !== n);
    const t0 = this.tells.length;
    this.tells = this.tells.filter((x) => low(x.to) !== n && low(x.from) !== n);
    this.#saveJson("karma.json", this.karma);
    this.#saveJson("quotes.json", this.quotes);
    this.#saveJson("tells.json", this.tells);
    return `${lines} log lines, ${q0 - this.quotes.items.length} quotes, ${t0 - this.tells.length} waiting messages${k ? ", karma" : ""}`;
  }

  // ---------- tell ----------
  addTell({ from, to, message }) {
    const msg = oneLine(message, 300);
    if (!nickOk(to)) return { ok: false, message: "That doesn't look like an IRC nick." };
    if (msg.length < 2) return { ok: false, message: "The message is empty." };
    const mine = this.tells.filter((x) => low(x.to) === low(to));
    if (mine.length >= 10) return { ok: false, message: `${to} already has 10 messages waiting.` };
    if (mine.filter((x) => low(x.from) === low(from)).length >= 3)
      return { ok: false, message: `You already have 3 messages waiting for ${to}.` };
    this.tells.push({ to, from, msg, t: this.now() });
    this.#saveJson("tells.json", this.tells);
    return { ok: true, message: `Saved. I'll pass it to ${to} next time they speak.` };
  }
  hasTells(nick) {
    return this.tells.some((x) => low(x.to) === low(nick));
  }
  takeTells(nick) {
    const mine = this.tells.filter((x) => low(x.to) === low(nick));
    if (!mine.length) return [];
    this.tells = this.tells.filter((x) => !mine.includes(x));
    this.#saveJson("tells.json", this.tells);
    return mine.map((x) => ({ ...x, when: ago(this.now() - x.t) }));
  }

  // ---------- quotes ----------
  addQuote({ nick, words, addedBy }) {
    const n = low(nick);
    const w = low(oneLine(words, 200));
    if (w.length < 3) return { ok: false, message: "Give a few words from the line to quote." };
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const e = this.lines[i];
      if (low(e.nick) === n && low(e.text).includes(w)) {
        if (this.quotes.items.some((q) => low(q.nick) === n && q.text === e.text))
          return { ok: true, message: "That one's already in the quote book." };
        const q = { id: this.quotes.next++, nick: e.nick, text: e.text, t: e.t, by: addedBy };
        this.quotes.items.push(q);
        this.#saveJson("quotes.json", this.quotes);
        return { ok: true, message: `Quote #${q.id} saved: <${q.nick}> ${q.text}` };
      }
    }
    return { ok: false, message: `I can't find ${nick} saying that in the log, so I can't quote it.` };
  }
  quote({ nick, query, id } = {}) {
    let pool = this.quotes.items;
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
    this.#saveJson("quotes.json", this.quotes);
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
    if (applied.length) this.#saveJson("karma.json", this.karma);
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
