// IRC conversation gate for an OpenClaw bot: who it listens to, follow-up windows,
// and reply cleanup. Pure logic with no OpenClaw imports, so it can be tested with plain node.

const REACTION_WORD =
  /^(?:(?:h[aeiou]+)+h?|a?ha+|l+o+l+[sz]?|lmf?a+o+|rofl|xd+|omg|wow|ok|okay|k|yep|yeah|yup|nice|same|mood|damn|dang|oof|ooh|aww+|heh+)$/;
const GREETING =
  "(?:hey|hi|hiya|hello|yo|sup|what'?s up|whats up|thanks|thank you|ty|bye|night|good night|morning|good morning|evening|welcome|congrats|lol|haha|oh|ok|okay)";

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
  aliases: {}, // { "nick": ["alias", ...] } other names people go by
  sanitize: true,
  garbledReply: "Sorry, that came out garbled. Could you ask again?",
};

export class IrcFollowupGate {
  constructor(config = {}) {
    this.cfg = { ...DEFAULTS, ...config };
    this.ignored = new Set((this.cfg.ignoredNicks || []).map(lower));
    this.owners = new Set((this.cfg.ownerMasks || []).map(lower));
    this.aliasOwner = new Map(); // alias -> nick
    this.aliasesOf = new Map(); // nick -> [aliases]
    for (const [owner, list] of Object.entries(this.cfg.aliases || {})) {
      const o = lower(owner);
      const keep = (list || []).filter((a) => a.length >= 3).map(lower);
      this.aliasesOf.set(o, keep);
      for (const a of keep) this.aliasOwner.set(a, o);
    }
    this.followup = new Map(); // nick -> { t, n }
    this.unseen = new Map(); // chan -> { nick, t }
    this.lastSpeaker = new Map(); // chan -> nick
    this.roster = new Map(); // chan -> Set(nick)
    this.buffer = new Map(); // chan -> [{ nick, text, t }]
  }

  isOwner(senderId) {
    return this.owners.has(lower(senderId));
  }

  // Decide whether a channel line reaches the bot. Returns { pass, direct, followup, reason, logged }.
  inbound({ nick, senderId, chan, text, now }) {
    const n = lower(nick);
    const c = lower(chan);
    const raw = String(text ?? "");
    if (this.ignored.has(n)) return { pass: false, reason: "ignored nick", logged: false };
    if (!this.roster.has(c)) this.roster.set(c, new Set());
    this.roster.get(c).add(n);

    const me = this.cfg.nick;
    if (!me) return { pass: true, direct: true, reason: "no nick configured", logged: true };
    const meRe = esc(me);
    let body = raw;
    let addressed = false;
    for (const p of [`${me}:`, `${me},`, `${me} `]) {
      if (lower(body).startsWith(lower(p))) {
        body = body.slice(p.length).trim();
        addressed = true;
        break;
      }
    }
    if (!addressed) {
      addressed =
        new RegExp(`^\\W*${meRe}(?![\\w-])`, "i").test(raw) ||
        new RegExp(`(?<![\\w-])${meRe}[^\\w]*$`, "i").test(raw);
    }

    // Slash commands: owners only, and only bare ("/new"); everyone else's are dropped.
    if (body.trimStart().startsWith("/")) {
      if (this.isOwner(senderId)) {
        // A command isn't conversation: close their follow-up window, and make sure the
        // command's own reply ("New session started.") doesn't reopen it.
        this.followup.delete(n);
        if (this.lastSpeaker.get(c) === n) this.lastSpeaker.delete(c);
        return { pass: true, direct: true, reason: "owner command", logged: true };
      }
      this.#remember(c, n, raw, now);
      return { pass: false, reason: "slash command from non-owner", logged: true };
    }

    if (addressed) {
      this.followup.set(n, { t: now, n: 0 });
      this.lastSpeaker.set(c, n);
      return { pass: true, direct: true, reason: "named", logged: true };
    }

    const st = this.followup.get(n);
    const secs = this.cfg.followupSeconds;
    let why = !st
      ? "no recent address"
      : secs <= 0
        ? "follow-up mode off"
        : now - st.t > secs * 1000
          ? `window expired (${Math.round((now - st.t) / 1000)}s > ${secs}s)`
          : st.n >= this.cfg.followupMax
            ? `follow-up limit reached (${st.n}/${this.cfg.followupMax})`
            : /^\s*[^\s:,]{2,30}[:,]\s/.test(raw)
              ? "addressed to someone else"
              : "";

    if (!why) {
      const low = lower(raw);
      const others = new Set([...(this.roster.get(c) || []), ...this.aliasesOf.keys()]);
      others.delete(n);
      others.delete(lower(me));
      for (const o of others) {
        const names = [o, ...(this.aliasesOf.get(o) || [])];
        if (names.some((nm) => nm.length >= 3 && addressedTo(low, nm))) {
          why = `addressed to ${o}`;
          break;
        }
      }
    }

    if (!why && this.cfg.interruptSeconds > 0) {
      const u = this.unseen.get(c);
      if (u && u.nick !== n && u.t > st.t && now - u.t <= this.cfg.interruptSeconds * 1000) {
        why = `${u.nick} spoke ${Math.round((now - u.t) / 1000)}s before this and the bot didn't see it`;
      }
    }

    if (why) {
      const words = lower(raw).match(/[a-z']+/g) || [];
      const reaction = words.length === 0 || words.every((w) => REACTION_WORD.test(w));
      const capped = why.startsWith("follow-up limit reached");
      if (!(reaction || capped)) this.unseen.set(c, { nick: n, t: now });
      this.#remember(c, n, raw, now);
      return { pass: false, reason: why, logged: Boolean(st) };
    }

    st.t = now;
    st.n += 1;
    this.lastSpeaker.set(c, n);
    return { pass: true, followup: true, reason: `follow-up ${st.n}/${this.cfg.followupMax}`, logged: true };
  }

  // The bot replied in a channel: restart the windows of everyone it named, else the last speaker.
  onReply({ chan, text, now }) {
    const c = lower(chan);
    const low = lower(text);
    let hit = false;
    const candidates = new Set([...this.followup.keys(), ...this.aliasOwner.keys()]);
    for (const name of candidates) {
      if (name.length < 3) continue;
      if (new RegExp(`(?<![\\w-])${esc(name)}(?![\\w-])`, "i").test(low)) {
        const st = this.followup.get(this.aliasOwner.get(name) || name);
        if (st) {
          st.t = now;
          hit = true;
        }
      }
    }
    if (!hit) {
      const last = this.lastSpeaker.get(c);
      const st = last && this.followup.get(last);
      if (st) st.t = now;
    }
  }

  // A follow-up was answered with NO_REPLY: give the slot back.
  onSilence(nick) {
    const st = this.followup.get(lower(nick));
    if (st && st.n > 0) st.n -= 1;
  }

  #remember(c, n, text, now) {
    if (!this.cfg.bufferLines) return;
    if (!this.buffer.has(c)) this.buffer.set(c, []);
    const b = this.buffer.get(c);
    b.push({ nick: n, text, t: now });
    while (b.length > this.cfg.bufferLines) b.shift();
  }

  // Channel lines the bot didn't receive since it was last shown them. Clears the buffer.
  takeMissed(chan) {
    const c = lower(chan);
    const b = this.buffer.get(c) || [];
    this.buffer.set(c, []);
    return b;
  }
}

function addressedTo(low, name) {
  const e = esc(name);
  return (
    new RegExp(`^\\W*(?:${GREETING}\\W+)*${e}(?![\\w-])`).test(low) || // opens the line
    new RegExp(`,\\s*${e}\\W*$`).test(low) || // ", name" at the end
    new RegExp(`\\b${GREETING}\\W+${e}(?![\\w-])`).test(low) // right after a greeting
  );
}

// ---- outgoing cleanup ------------------------------------------------------

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}️‍⃣]/gu;
const STAMP = /\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? \d{4}-\d{2}-\d{2} \d{1,2}:\d{2}(?::\d{2})?(?: [A-Z]{2,5})?\]\s*/g;

// Make a model reply safe for IRC and screen readers.
export function sanitizeReply(text, { nick = "", garbledReply = DEFAULTS.garbledReply } = {}) {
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
  s = s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/(^|\s)\*(\S[^*]*?)\*(?=\s|$|[.,!?])/g, "$1$2");
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/^[ \t]*(?:[-*•]|\d+[.)])[ \t]+/gm, "");
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?])/g, "$1").trim();
  return s;
}
