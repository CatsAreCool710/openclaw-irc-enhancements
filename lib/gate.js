// IRC conversation gate for an OpenClaw bot: who it listens to, follow-up windows,
// and reply cleanup. Pure logic with no OpenClaw imports, so it can be tested with plain node.

const REACTION_WORD =
  /^(?:(?:h[aeiou]+)+h?|a?ha+|l+o+l+[sz]?|lmf?a+o+|rofl|xd+|omg|wow|ok|okay|k|yep|yeah|yup|nice|same|mood|damn|dang|oof|ooh|aww+|heh+)$/;
const GREETING =
  "(?:hey|hi|hiya|hello|yo|sup|what'?s up|whats up|thanks|thank you|ty|bye|night|good night|morning|good morning|evening|welcome|congrats|lol|haha|oh|ok|okay)";
// Words before a trailing nick that make it part of the sentence, not who it's said to.
const OBJECT_WORDS =
  "(?:with|than|to|at|for|from|about|like|and|or|of|by|on|in|as|ask|tell|told|asked|called|named|is|was|be|beat|beats|love|loves|hate|hates|meet|met|see|saw|vs|versus|unlike|by)";

// Words that open a sentence with "word:" or "word," without addressing anyone.
const INTERJECTIONS = new Set(("wow well ok okay oh ah aw aww ahh hmm hm um uh yes yeah yep yup no nope nah lol lmao haha heh " +
  "hey hi hello so and but also anyway btw fyi ps note edit update fwiw tldr imo honestly seriously true right sure " +
  "nice cool damn dang oops oof ugh meh omg wait look listen see thanks thank ty sorry please plus question answer " +
  "warning tip fun fact story result results reminder protip spoiler").split(" "));

// "hush", "stfu", "juniper shoosh", "ok shut up please": the whole line (once the bot's name and
// punctuation are taken out) is a request to be quiet. Longer lines ("be quiet for an hour", "don't
// shush me") still go to the model.
const HUSH_RE = new RegExp(
  String.raw`^(?:(?:ok|okay|oh|no|nah|now|please|pls|plz|just|lol|omg|jeez|god|dude|girl|bot|you|for real|seriously)\s+)*` +
    String.raw`(?:hush|shush+|shoosh+|sh+|stfu|shut\s*up|shut\s+it|shut\s+your\s+\w+|be\s+quiet|quiet|zip\s+it|pipe\s+down|stop\s+talking|enough|silence|stop)` +
    String.raw`(?:\s+(?:now|please|pls|plz|already|lol|you|bot|girl|for\s+(?:a\s+)?(?:bit|while|minute|min|sec|second|now)))*$`,
  "i",
);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lower = (s) => String(s ?? "").toLowerCase();

export const DEFAULTS = {
  nick: "", // the bot's IRC nick; the plugin falls back to channels.irc.nick
  ignoredNicks: [],
  ownerMasks: [], // full nick!user@host masks allowed to run bare /commands in the channel
  followupSeconds: 120,
  followupMax: 4,
  interruptSeconds: 0, // 0 = off
  bufferLines: 15,
  hushMinutes: 10, // after an owner's "hush": only lines naming the bot reach it for this long (0 = no hold)
  aliases: {}, // { "nick": ["alias", ...] } other names people go by
  sanitize: true,
  garbledReply: "Sorry, that came out garbled. Could you ask again?",
  stockOpeners: [], // words cut from the very start of a reply ("Ha, ..."), e.g. ["Ha", "Oh", "Fair enough"]
  finalizeReplies: true, // stop OpenClaw's plan-completion check replacing chat answers after tool calls
};

// "/new", "/stop": a command for OpenClaw itself ("/home/dave is full" and "/2 cents" are just talk)
export const isSlash = (text) => /^\s*\/[a-z][\w-]*(?:\s|$)/i.test(String(text ?? ""));

const fk = (c, n) => `${c}\u0000${n}`;

export class IrcFollowupGate {
  constructor(config = {}) {
    this.cfg = { ...DEFAULTS, ...config };
    // Plain nicks, plus patterns: "spambot*" (glob: * any run, ? one character) or "/regex/".
    this.ignored = new Set();
    this.ignoredPatterns = [];
    for (const entry of this.cfg.ignoredNicks || []) this.addIgnore(entry);
    this.owners = new Set((this.cfg.ownerMasks || []).map(lower));
    this.aliasOwner = new Map(); // alias -> nick
    this.aliasesOf = new Map(); // nick -> [aliases]
    for (const [owner, list] of Object.entries(this.cfg.aliases || {})) {
      const o = lower(owner);
      const keep = (list || []).filter((a) => a.length >= 3).map(lower);
      this.aliasesOf.set(o, keep);
      for (const a of keep) this.aliasOwner.set(a, o);
    }
    this.followup = new Map(); // "chan\0nick" -> { t, n }: a window is for the channel it was opened in
    this.unseen = new Map(); // chan -> { nick, t }
    this.lastSpeaker = new Map(); // chan -> nick
    this.roster = new Map(); // chan -> Set(nick)
    this.buffer = new Map(); // chan -> [{ nick, text, t }]
    this.lastReplyAt = new Map(); // chan -> when the bot last replied there
    this.hushed = new Map(); // chan -> { at, until } after an owner's "hush"
    this.namedAt = new Map(); // chan -> when someone last named the bot
  }

  /** Is the whole line a request to be quiet? */
  isHush(raw) {
    const me = this.cfg.nick ? esc(this.cfg.nick) : null;
    let t = lower(raw);
    if (me) t = t.replace(new RegExp(`(?<![\\w-])${me}_*(?![\\w-])`, "gi"), " ");
    const clean = (s) => s.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
    // the whole line, or its last sentence/clause ("I wish. I'm done now. Hush.", "Thanks, now hush")
    const last = clean(t.split(/[.!?;,]+/).filter((x) => clean(x)).pop() ?? "");
    t = clean(t);
    // (a question's last word isn't an order: "how's the channel today, quiet?")
    return Boolean(t) && (HUSH_RE.test(t) || (Boolean(last) && !/\?\s*$/.test(raw) && HUSH_RE.test(last)));
  }

  /** Has an owner hushed the bot in this channel? */
  isHushed(chan, now) {
    const h = this.hushed.get(lower(chan));
    return Boolean(h && now < h.until);
  }

  /** Should a reply about to go out be dropped? Yes within 20 s of an owner's hush, unless someone named the bot since. */
  dropReply(chan, now) {
    const c = lower(chan);
    const h = this.hushed.get(c);
    return Boolean(h && now - h.at < 20_000 && !((this.namedAt.get(c) ?? 0) > h.at));
  }

  isOwner(senderId) {
    return this.owners.has(lower(senderId));
  }

  addIgnore(entry) {
    const e = String(entry ?? "").trim();
    if (!e) return;
    const re = e.match(/^\/(.+)\/([a-z]*)$/);
    if (re) {
      try {
        this.ignoredPatterns.push({ source: e, re: new RegExp(re[1], re[2].includes("i") ? re[2] : re[2] + "i") });
      } catch {
        /* invalid regex: skip it */
      }
    } else if (/[*?]/.test(e)) {
      const body = e.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      this.ignoredPatterns.push({ source: e, re: new RegExp(`^${body}$`, "i") });
    } else this.ignored.add(lower(e));
  }

  isIgnored(nick) {
    const n = lower(nick);
    return this.ignored.has(n) || this.ignoredPatterns.some((p) => p.re.test(n));
  }

  // Someone changed nick: carry their follow-up window and "last speaker" over.
  renameNick(oldNick, newNick) {
    const o = lower(oldNick), n = lower(newNick);
    if (o === n) return;
    for (const [k, st] of [...this.followup]) if (k.endsWith(`\u0000${o}`)) { this.followup.delete(k); this.followup.set(fk(k.split("\u0000")[0], n), st); }
    for (const [c, who] of this.lastSpeaker) if (who === o) this.lastSpeaker.set(c, n);
    for (const set of this.roster.values()) if (set.delete(o)) set.add(n);
  }

  ignoreList() {
    return [...this.ignored, ...this.ignoredPatterns.map((p) => p.source)];
  }

  // Nicks to recognize besides the ones who've spoken: everyone in the channel (peopleIn, set by the
  // plugin) and the ignore list ("bot*" counts as "bot").
  #quietNames(chan) {
    let here = [];
    try { here = this.peopleIn?.(chan) ?? []; } catch { /* the ignore list is still good */ }
    const ign = (this.cfg.ignoredNicks ?? []).map((x) => String(x ?? "").trim()).filter((x) => /^[^\s*?/]{3,}\**$/.test(x)).map((x) => x.replace(/\*+$/, ""));
    return [...new Set([...here.map(String), ...ign])].filter((x) => x.length >= 3);
  }

  // Does the line open with someone else's nick ("carol: lol", "dave, tea?")? "word:" is IRC's
  // nick-completion style, so it counts unless the word is a common interjection; "word," only
  // counts for a nick or alias seen in this channel, since sentences open that way all the time.
  #leadsWithOtherNick(raw, c, self, me) {
    const m = String(raw).match(/^\s*([^\s:,]{2,30})([:,])\s/);
    if (!m) return false;
    const w = lower(m[1]);
    if (w === self || w.replace(/_+$/, "") === lower(me)) return false;
    const known = (this.roster.get(c)?.has(w) ?? false) || this.aliasOwner.has(w) || this.aliasesOf.has(w);
    if (m[2] === ",") return known;
    return known || !INTERJECTIONS.has(w);
  }

  // Decide whether a channel line reaches the bot. Returns { pass, direct, followup, reason, logged }.
  inbound({ nick, senderId, chan, text, now }) {
    const n = lower(nick);
    const c = lower(chan);
    const raw = String(text ?? "");
    if (this.isIgnored(n)) return { pass: false, reason: "ignored nick", logged: false };
    if (!this.roster.has(c)) this.roster.set(c, new Set());
    this.roster.get(c).add(n);

    const me = this.cfg.nick;
    if (!me) return { pass: true, direct: true, reason: "no nick configured", logged: true };
    // "Juniper_" too: after a dropped connection the bot can come back on a fallback nick for a
    // while (the old connection still holds the real one), and people address what they see.
    const meRe = `${esc(me)}_*`;
    let body = raw;
    let addressed = false;
    const lead = new RegExp(`^${meRe}(?:[:,]|\\s)`, "i").exec(body);
    if (lead) {
      body = body.slice(lead[0].length).trim();
      addressed = true;
    }
    // "hey Juniper how are you", "ok Juniper, ...": a greeting first, then the name. Not "ok Juniper is
    // down again", which is about the bot.
    if (!addressed) {
      const hail = new RegExp(`^\\W*(?:hey|hi|hiya|hello|yo|ok|okay|thanks|thank you|good (?:morning|night|evening|afternoon)|morning|evening|grand rising)[\\s,!.]+(?:there[\\s,]+)?${meRe}(?:[:,!?.]|\\s+(?!(?:is|was|has|had|does|doesn'?t|did|didn'?t|isn'?t|wasn'?t|hasn'?t|can'?t|won'?t|says|said|keeps|got|needs|thinks|and|or)\\b)|$)`, "i").exec(raw);
      if (hail) { body = raw.slice(hail[0].length).trim(); addressed = true; }
    }
    if (!addressed) {
      addressed =
        new RegExp(`^\\W*${meRe}(?![\\w-])`, "i").test(raw) ||
        // at the end, or just before the links at the end ("transcribe that, Delaney https://...")
        new RegExp(`(?<![\\w-])${meRe}[^\\w]*$`, "i").test(raw.replace(/(?:\s+(?:<?https?:\/\/\S+))+\s*$/i, ""));
    }

    // Slash commands: owners only, and only bare ("/new"); everyone else's are dropped.
    if (isSlash(body)) {
      if (this.isOwner(senderId)) {
        // A command isn't conversation: close their follow-up window, and make sure the
        // command's own reply ("New session started.") doesn't reopen it.
        this.followup.delete(fk(c, n));
        if (this.lastSpeaker.get(c) === n) this.lastSpeaker.delete(c);
        return { pass: true, direct: true, reason: "owner command", logged: true };
      }
      this.#remember(c, String(nick ?? n), raw, now);
      return { pass: false, reason: "slash command from non-owner", logged: true };
    }

    // "hush" / "stfu" said to the bot (by name, in a follow-up window, or right after it spoke): no
    // reply at all. It closes the speaker's window; from an owner it closes everyone's and, for
    // hushMinutes, lets only lines that name the bot through.
    const open = this.followup.get(fk(c, n));
    const toBot = addressed || (open && now - open.t <= this.cfg.followupSeconds * 1000) ||
      now - (this.lastReplyAt.get(c) ?? 0) <= (this.cfg.reactSeconds ?? 60) * 1000;
    if (toBot && this.isHush(raw)) {
      const owner = this.isOwner(senderId);
      this.followup.delete(fk(c, n));
      if (this.lastSpeaker.get(c) === n) this.lastSpeaker.delete(c);
      if (owner) {
        for (const k of [...this.followup.keys()]) if (k.startsWith(`${c}\u0000`)) this.followup.delete(k);
        this.lastSpeaker.delete(c);
        this.unseen.delete(c);
        this.hushed.set(c, { at: now, until: now + (Number(this.cfg.hushMinutes) || 0) * 60_000 });
      }
      return { pass: false, hush: true, owner, reason: owner ? "hushed by an owner" : "told to hush", logged: true };
    }

    if (addressed) {
      this.namedAt.set(c, now);
      // an owner naming the bot again ends their hush
      if (this.isOwner(senderId)) this.hushed.delete(c);
      this.followup.set(fk(c, n), { t: now, n: 0 });
      this.lastSpeaker.set(c, n);
      return { pass: true, direct: true, reason: "named", logged: true };
    }

    const st = this.followup.get(fk(c, n));
    const secs = this.cfg.followupSeconds;
    // Someone who was talking with the bot recently asks a question right after its latest reply
    // ("was that really 2016?"): they're reacting to what it just said, so their window reopens.
    const lastReply = this.lastReplyAt.get(c) ?? 0;
    if (st && secs > 0 && now - st.t > secs * 1000 && now - st.t <= (this.cfg.recentPartnerMinutes ?? 15) * 60_000 &&
        now - lastReply <= (this.cfg.reactSeconds ?? 60) * 1000 && /\?[\s)\].!]*$/.test(raw)) {
      st.t = now;
      st.n = 0;
    }
    let why = this.isHushed(c, now)
      ? "hushed: only lines naming the bot get through"
      : !st
      ? "no recent address"
      : secs <= 0
        ? "follow-up mode off"
        : now - st.t > secs * 1000
          ? `window expired (${Math.round((now - st.t) / 1000)}s > ${secs}s)`
          : st.n >= this.cfg.followupMax
            ? `follow-up limit reached (${st.n}/${this.cfg.followupMax})`
            : this.#leadsWithOtherNick(raw, c, n, me)
              ? "addressed to someone else"
              : "";

    if (!why) {
      const low = lower(raw);
      const others = new Set([...(this.roster.get(c) || []), ...this.aliasesOf.keys()]);
      others.delete(n);
      others.delete(lower(me));
      // people who haven't spoken since the bot started, and names it ignores ("what's new Dubbo", said to
      // another bot): it knows they're there too. A quiet nick can be an ordinary word ("I need an
      // espresso"), so without a comma it has to be written the way the nick is, capital and all.
      const quiet = this.#quietNames(chan).filter((q) => !others.has(lower(q)) && lower(q) !== n && lower(q).replace(/_+$/, "") !== lower(me));
      const q = quiet.find((nm) => low.includes(lower(nm)) && addressedQuietly(raw, nm));
      if (q) why = `addressed to ${lower(q)}`;
      for (const o of why ? [] : others) {
        const names = [o, ...(this.aliasesOf.get(o) || [])];
        if (names.some((nm) => nm.length >= 3 && low.includes(nm) && addressedTo(low, nm))) {
          why = `addressed to ${o}`;
          break;
        }
      }
    }

    if (!why && this.cfg.interruptSeconds > 0) {
      const u = this.unseen.get(c);
      // (someone who spoke before its latest reply is no interruption, and a line with its name in it is never one)
      const names = lower(raw).includes(lower(me));
      if (u && !names && u.nick !== n && u.t > Math.max(st.t, lastReply) && now - u.t <= this.cfg.interruptSeconds * 1000) {
        why = `${u.nick} spoke ${Math.round((now - u.t) / 1000)}s before this and the bot didn't see it`;
      }
    }

    if (why) {
      const words = lower(raw).match(/[a-z']+/g) || [];
      const reaction = words.length === 0 || words.every((w) => REACTION_WORD.test(w));
      const capped = why.startsWith("follow-up limit reached");
      if (!(reaction || capped)) this.unseen.set(c, { nick: n, t: now });
      this.#remember(c, String(nick ?? n), raw, now);
      // They've turned to talk to someone else: their next un-named line ("not bad actually") is far
      // more likely for that person than for the bot, so the window with the bot closes. Naming the
      // bot again opens a fresh one.
      if (why.startsWith("addressed to")) this.followup.delete(fk(c, n));
      return { pass: false, reason: why, logged: Boolean(st) };
    }

    st.t = now;
    st.n += 1;
    this.lastSpeaker.set(c, n);
    return { pass: true, followup: true, last: st.n >= this.cfg.followupMax, reason: `follow-up ${st.n}/${this.cfg.followupMax}`, logged: true };
  }

  // The bot replied in a channel: restart the windows of everyone it named, else the last speaker.
  onReply({ chan, text, now }) {
    const c = lower(chan);
    this.lastReplyAt.set(c, now);
    const low = lower(text);
    let hit = false;
    const candidates = new Set([...[...this.followup.keys()].filter((k) => k.startsWith(`${c}\u0000`)).map((k) => k.slice(c.length + 1)), ...this.aliasOwner.keys()]);
    for (const name of candidates) {
      if (name.length < 3) continue;
      if (new RegExp(`(?<![\\w-])${esc(name)}(?![\\w-])`, "i").test(low)) {
        const st = this.followup.get(fk(c, this.aliasOwner.get(name) || name));
        if (st) {
          st.t = now;
          hit = true;
        }
      }
    }
    if (!hit) {
      const last = this.lastSpeaker.get(c);
      const st = last && this.followup.get(fk(c, last));
      if (st) st.t = now;
    }
  }

  // Someone is interacting with the bot without naming it (a game guess, a game command): open or
  // refresh their window, so what they say next ("ugh, I'm bad at this") reaches the bot too.
  openWindow({ nick, chan, now }) {
    const n = lower(nick), k = fk(lower(chan), n);
    const st = this.followup.get(k);
    if (st && now - st.t <= this.cfg.followupSeconds * 1000) st.t = now;
    else this.followup.set(k, { t: now, n: 0 });
    this.lastSpeaker.set(lower(chan), n);
  }

  // A follow-up was answered with NO_REPLY: give the slot back.
  onSilence(nick, chan) {
    const st = this.followup.get(fk(lower(chan), lower(nick)));
    if (st && st.n > 0) st.n -= 1;
  }

  // A line that reached the bot's gate but is shown to it as background, not as a new turn.
  addMissed({ chan, nick, text, now }) { this.#remember(lower(chan), String(nick), String(text ?? ""), now); }

  #remember(c, n, text, now) {
    if (this.optedOut?.(n)) return; // asked not to be kept
    if (!this.cfg.bufferLines) return;
    if (!this.buffer.has(c)) this.buffer.set(c, []);
    const b = this.buffer.get(c);
    b.push({ nick: n, text, t: now });
    while (b.length > this.cfg.bufferLines) b.shift();
  }

  // "forget me": their waiting background lines and open windows
  forgetNick(nick) {
    const n = lower(nick);
    for (const [c, b] of this.buffer) this.buffer.set(c, b.filter((x) => lower(x.nick) !== n));
    for (const k of [...this.followup.keys()]) if (k.endsWith(`\u0000${n}`)) this.followup.delete(k);
    return null;
  }

  // Channel lines the bot didn't receive since it was last shown them. Clears the buffer.
  takeMissed(chan) {
    const c = lower(chan);
    const b = this.buffer.get(c) || [];
    this.buffer.set(c, []);
    return b;
  }
}

function addressedQuietly(raw, name) {
  const e = esc(name), low = lower(raw), l = esc(lower(name));
  if (new RegExp(`^\\W*(?:${GREETING}\\W+)*${l}\\s*[:,]`).test(low) || new RegExp(`,\\s*${l}\\W*$`).test(low) || new RegExp(`\\bearth\\s+to\\s+${l}\\W*$`).test(low)) return true;
  return /\p{Lu}/u.test(name) && new RegExp(`(?<![\\w-])${e}(?![\\w-])`).test(raw) && !new RegExp(`\\b(?:an?|the|some|my|your|this|that|more|any|no|his|her|their|our)\\s+${l}\\W*$`).test(low) && addressedTo(low, lower(name));
}
function addressedTo(low, name) {
  const e = esc(name);
  return (
    new RegExp(`^\\W*(?:${GREETING}\\W+)*${e}(?![\\w-])`).test(low) || // opens the line
    new RegExp(`,\\s*${e}\\W*$`).test(low) || // ", name" at the end
    // "that does sound delicious name" at the end, but not when the name is part of the sentence
    // ("I agree with name", "smarter than name", "ask name")
    (new RegExp(`\\s${e}[\\s.!?:;)(]*$`).test(low) && !new RegExp(`\\b${OBJECT_WORDS}\\s+${e}[\\s.!?:;)(]*$`).test(low)) ||
    new RegExp(`\\b${GREETING}\\W+${e}(?![\\w-])`).test(low) // right after a greeting
  );
}

// ---- outgoing cleanup ------------------------------------------------------

// Emoji are dropped (screen readers read them out), except the game-board squares, which only
// appear when someone asks to see a board, and the duck that opens a duck-hunt announcement.
const EMOJI = /(?![\u{1F7E8}\u{1F7E9}⬛⬜\u{1F986}])[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}️‍⃣]/gu;
const STAMP = /\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? \d{4}-\d{2}-\d{2} \d{1,2}:\d{2}(?::\d{2})?(?: [A-Z]{2,5})?\]\s*/g;

// Make a model reply safe for IRC and screen readers.
// A stock opener the model keeps reaching for ("Ha, Jerry, that's...", "Got it, rice hulls..."),
// cut from the very start of a reply. Only when followed by a comma, full stop, "!" or a dash and
// more text: "Ha!" alone, "Oh no, ..." and a laugh mid-reply stay. The next word gets a capital
// unless it's someone being addressed ("danestange, ...").
export function stripStockOpener(text, openers = []) {
  const s = String(text ?? "");
  if (!openers?.length) return s;
  const alt = openers.map((o) => esc(String(o).trim())).filter(Boolean).join("|");
  if (!alt) return s;
  const m = new RegExp(`^\\s*(?:${alt})(?:[,.!…]+|\\s+[-–—])\\s+(?=\\S)`, "i").exec(s);
  if (!m) return s;
  const rest = s.slice(m[0].length);
  if (rest.replace(/\W/g, "").length < 2) return s;
  if (/^[a-z][\w\-\[\]\\`^{}|]*[,:]\s/.test(rest) && !/^(?:so|and|but|well|yes|no|yeah|nope|sure|okay|ok|right|still|then)[,:]/i.test(rest)) return rest;
  return rest[0].toUpperCase() + rest.slice(1);
}

export function sanitizeReply(text, { nick = "", garbledReply = DEFAULTS.garbledReply, openers = [] } = {}) {
  let s = String(text ?? "");
  // leaked thinking and special tokens
  const ch = s.lastIndexOf("channel|>");
  if (ch >= 0) s = s.slice(ch + "channel|>".length);
  s = s.replace(/<\|[^|>]{0,40}\|>/g, "").replace(/<｜[^｜]{0,60}｜>/g, "");
  // the whole reply is a tool call or JSON blob
  const t = s.trim();
  if (/^\{[\s\S]*"(?:name|tool|arguments|function)"[\s\S]*\}$/.test(t) || /^<\/?(?:tool|function)[\w_-]*/i.test(t)) return garbledReply;
  s = s.replace(EMOJI, "");
  s = s.replace(/\[follow-up\]\s*/gi, "");
  s = s.replace(STAMP, "");
  if (nick) s = s.replace(new RegExp(`^\\s*${esc(nick)}\\s*:\\s*`, "i"), "");
  // markdown that IRC shows literally and screen readers read aloud
  s = s.replace(/(?<![\w*])\*\*(?=\S)(.+?)(?<=\S)\*\*(?![\w*])/g, "$1").replace(/(?<![\w_])__(?=\S)([^_]*[^\w\s][^_]*|[^_]*\s[^_]*)__(?!\w)/g, "$1").replace(/(^|\s)\*(\S[^*]*?)\*(?=\s|$|[.,!?])/g, "$1$2");
  // markdown code spans (`like this`, no spaces inside): drop the backticks. A lone backtick or one
  // starting a word, like the game commands `board and `tiles, is left alone.
  s = s.replace(/`([^`\s]+)`/g, "$1");
  s = s.replace(/^[ \t]*[-*•][ \t]+/gm, "");
  if ((s.match(/^[ \t]*\d+[.)][ \t]+/gm) ?? []).length > 1) s = s.replace(/^[ \t]*\d+[.)][ \t]+/gm, ""); // a list ("42. That's it." isn't)
  s = s.replace(/^#{1,6}\s+/gm, "");
  // "/me waves" in the middle of a message isn't an action there: said in words instead
  if (nick) s = s.replace(/(\S)\s+\/me\s+(?=\w)/g, (_, a) => `${a} ${nick} `);
  s = s.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?]+)(?=\s|$)/g, "$1").trim();
  return stripStockOpener(s, openers);
}

// "Say my name if you want to keep chatting": the bot copies this nudge from its own earlier replies
// into turns that shouldn't have it. Returns { text, nudge } with a trailing nudge sentence cut off
// (nudge holds what was cut, or "" when there was none). With botNick, "Say Juniper if..." counts too.
// When the nudge is only the last clause ("Don't let it get to you, and say my name if..."), only
// that clause goes.
const NUDGE_WHY = /\b(?:keep|want|more|chat|going|again|need|anytime|whenever|if)\b/i;
const nudgeVerb = (botNick) => new RegExp(
  `\\b(?:say|holler|use|shout|ping|tag|mention|drop|throw|yell|call)\\b[^.!?…]{0,25}\\b(?:my name${botNick ? `|${esc(botNick)}_*` : ""})(?![\\w-])`, "i");
export function stripNameNudge(text, botNick = "") {
  const s = String(text ?? "");
  const m = s.match(/^([\s\S]*?[.!?…)"'])?(\s*)([^.!?…]*[.!?…]*["')]?\s*)$/);
  if (!m) return { text: s, nudge: "" };
  const head = m[1] ?? "";
  const tail = m[3] ?? "";
  const verb = nudgeVerb(botNick);
  if (!head.trim() || !verb.test(tail) || !NUDGE_WHY.test(tail)) return { text: s, nudge: "" };
  const at = tail.search(verb);
  const cut = Math.max(tail.lastIndexOf(", ", at), tail.lastIndexOf("; ", at));
  if (cut > 0) {
    const keep = tail.slice(0, cut).trim();
    return { text: `${head}${m[2] ?? " "}${keep}.`, nudge: tail.slice(cut).replace(/^[,;]\s*(?:and|so|but|or)?\s*/i, "").trim() };
  }
  return { text: head.trimEnd(), nudge: tail.trim() };
}
