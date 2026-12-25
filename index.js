// openclaw-irc-enhancements: makes an OpenClaw IRC bot good company in a channel.
//  - Conversation gate: answers when its nick starts or ends a line, follow-up windows, lines aimed
//    at others left alone, missed-line context, ignore list (wildcards), reply cleanup, no
//    duplicate or replaced replies.
//  - Channel log: seen, search, catch-up, tell, quote book, karma, stats.
//  - Helper nick on its own connection: reminders, birthdays, owner reports, and (when it stays
//    connected) presence: who's here, ops, topic, nick changes, kicks, welcomes.
//  - Flood and loop protection, quiet modes and quiet hours, privacy opt-out and "forget me",
//    per-channel instructions, optional Honcho identity mapping.
// Every part can be switched off. IRC only; other OpenClaw channels are untouched.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { isSlash, IrcFollowupGate, sanitizeReply, stripNameNudge } from "./lib/gate.js";
import { ChannelLog, notReallyAround } from "./lib/chanlog.js";
import { isMaintenanceNotice, isSilenceLeak, isStockRefusal, stripReasoningLeak, stripToolMarkup } from "./lib/notices.js";
import { Bursts } from "./lib/burst.js";
import { LinkVectors } from "./lib/linkvec.js";
import { Reminders } from "./lib/reminders.js";
import { Birthdays } from "./lib/birthdays.js";
import { Ops } from "./lib/ops.js";
import { PeerSync } from "./lib/peers.js";
import { HonchoMemory } from "./lib/honcho.js";
import { ChannelFeed, NOISE_PATTERNS } from "./lib/honchofeed.js";
import { sendIrcOnce } from "./lib/ircsend.js";
import { IrcClient } from "./lib/ircclient.js";
import { Presence } from "./lib/presence.js";
import { feedPresence } from "./lib/livepresence.js";
import { Greeter, awayWords } from "./lib/greeter.js";
import { SelfOps } from "./lib/selfops.js";
import { Guard } from "./lib/guard.js";
import { Quiet } from "./lib/quiet.js";
import { Privacy, POLICY } from "./lib/privacy.js";
import { PersonZones, localTime, validZone, offsetMinutes } from "./lib/zones.js";
import { MoreBuffer } from "./lib/more.js";
import { liveApi } from "./lib/live.js";
import { lineParts, splitChatty, splitGameLine, splitStory, typingDelayMs } from "./lib/split.js";
import { slapNote, SlapLimit, SLAP_RE } from "./lib/slap.js";
import { sampleLines } from "./lib/samples.js";
import { makeEndearments } from "./lib/endearments.js";
import { chanFor, privateWith, isOwner as ownerOf, IRC_FOLLOWUP_PASS as PASS, HELPER_SEND } from "./lib/util.js";

export { PASS };
const ID = "irc-enhancements";
// chat-links (or any plugin) tells us what a shared link is, for link history.
const LINK_TITLE = Symbol.for("openclaw.irc-enhancements.linkTitle");
// Keep the helper in a channel while another plugin needs it (a game): { stay, touch, leave, held }.
const HELPER_STAY = Symbol.for("openclaw.irc-enhancements.helperStay");
const HELPER_CLIENT = Symbol.for("openclaw.irc-enhancements.helperClient");
const HONCHO_FEED = Symbol.for("openclaw.irc-enhancements.honchoFeed");
// Lines the helper posts to start a bot turn for another plugin: Map token -> { note, for, id, expires }.
const HELPER_TRIGGERS = Symbol.for("openclaw.irc-enhancements.helperTriggers");
const JOIN_LISTENERS = Symbol.for("openclaw.irc-enhancements.onJoin");
const ZONES_API = Symbol.for("openclaw.irc-enhancements.zones");
// Plugins that fix the bot's outgoing text before cleanup: Map id -> ({ chan, to, text }) => text | { text?, whole } | undefined.
// whole: the line carries game text, so it's never split into several lines.
const OUTGOING_FIXERS = Symbol.for("openclaw.irc-enhancements.outgoing");
// tells plugins they may return { text, whole } (older versions only took a string)
globalThis[Symbol.for("openclaw.irc-enhancements.outgoingWhole")] = true;
// and { text, lines }: a story reply, sent as several short lines instead of "say more"
globalThis[Symbol.for("openclaw.irc-enhancements.outgoingLines")] = true;
const CHANNEL = "irc";
const nickOf = (senderId) => String(senderId ?? "").split("!")[0];
const chanOf = (v) => {
  const m = String(v ?? "").match(/[#&][^\s,:]+/);
  return m ? m[0] : "";
};
const low = (s) => String(s ?? "").toLowerCase();

export default definePluginEntry({
  id: ID,
  name: "IRC Enhancements",
  description: "IRC conversation gate, channel log, helper nick (reminders, presence, reports), flood and loop protection, quiet modes, privacy and per-channel instructions.",
  register(realApi) {
    const api = liveApi(realApi, ID); // OpenClaw may load this twice: the newest copy answers for both
    const log = api.logger ?? console;
    const cfg = { ...(api.pluginConfig ?? {}) };
    const ircConf = () => api.runtime?.config?.current?.()?.channels?.irc ?? {};
    if (!cfg.nick) cfg.nick = ircConf().nick || "";
    const nick = cfg.nick;
    const dir = cfg.dataDir || path.join(os.homedir(), ".openclaw", "plugin-data", ID);
    const tz = cfg.timeZone || "UTC";
    const owners = cfg.ownerMasks ?? [];
    const chanCfg = (chan) => cfg.channels?.[low(chan)] ?? cfg.channels?.[chan] ?? {};
    const on = (chan, feature, dflt = true) => (chanCfg(chan)[feature] ?? cfg.features?.[feature] ?? dflt) !== false;
    const isOwnerMask = (senderId) => owners.map(low).includes(low(senderId));

    // ---------- gate ----------
    const gate = new IrcFollowupGate(cfg);
    // Conversations in progress survive a plugin reload (a config change or an update): the gate's
    // live state is kept on globalThis and picked up by the new instance.
    const GATE_STATE = Symbol.for("openclaw.irc-enhancements.gateState");
    const kept = globalThis[GATE_STATE];
    for (const k of ["followup", "unseen", "lastSpeaker", "roster", "buffer", "lastReplyAt", "hushed", "namedAt"]) if (kept?.[k] instanceof Map) gate[k] = kept[k];
    globalThis[GATE_STATE] = { followup: gate.followup, unseen: gate.unseen, lastSpeaker: gate.lastSpeaker, roster: gate.roster, buffer: gate.buffer, lastReplyAt: gate.lastReplyAt, hushed: gate.hushed, namedAt: gate.namedAt,
      pending: kept?.pending ?? new Map(), deliveries: kept?.deliveries ?? new Map(), optLinks: kept?.optLinks ?? new Map() };
    if (nick) gate.addIgnore(`${nick}_*`); // our own fallback nicks from OpenClaw's second connection
    const pending = globalThis[GATE_STATE].pending; // sessionKey -> [{ nick, followup, chan, note }]
    const runs = new Map(); // runId -> { followupNicks }
    const bursts = new Bursts({ windowMs: (cfg.burstSeconds ?? 4) * 1000 });
    const lastAsker = new Map(); // chan -> nick the bot is replying to
    const slaps = new SlapLimit({ chanGapMs: (cfg.slap?.channelGapSeconds ?? 5) * 1000, perPerson: cfg.slap?.perPersonPerMinute ?? 3 });
    if (!nick) log.warn?.(`${ID}: no bot nick configured (set config.nick or channels.irc.nick); passing every line through`);

    // ---------- parts ----------
    const logOn = cfg.log?.enabled !== false;
    const chanlog = logOn ? new ChannelLog({ dir: path.join(dir, "log"), logDays: cfg.log?.days ?? 30, timeZone: tz }) : null;
    // link history by meaning, with the local embedding model (off if log.linkSearch.enabled is false)
    const ls = cfg.log?.linkSearch ?? {};
    const linkvec = chanlog && ls.enabled !== false ? new LinkVectors({ dir: path.join(dir, "log"), embedUrl: ls.embedUrl, model: ls.model, minScore: ls.minScore }) : null;
    const guard = cfg.guard?.enabled === false ? null : new Guard({
      perPersonPerMinute: cfg.guard?.perPersonPerMinute ?? 6, perChannelPerMinute: cfg.guard?.perChannelPerMinute ?? 15,
      loopTurns: cfg.guard?.loopTurns ?? 4, loopFastMs: (cfg.guard?.loopFastSeconds ?? 5) * 1000, loopBlockMinutes: cfg.guard?.loopBlockMinutes ?? 30 });
    const quiet = new Quiet({ file: path.join(dir, "quiet.json"), quietHours: Object.fromEntries(Object.entries(cfg.channels ?? {})
      .filter(([, v]) => v?.quietHours).map(([k, v]) => [low(k), { timeZone: tz, ...v.quietHours }])) });
    const privacy = cfg.privacy?.enabled === false ? null : new Privacy({ file: path.join(dir, "privacy.json"), links: globalThis[GATE_STATE].optLinks });
    const optedOut = (n) => Boolean(privacy?.isOptedOut(n));
    if (chanlog) globalThis[LINK_TITLE] = (url, title) => chanlog.setTitle(url, title);
    const zones = cfg.timeZones === false ? null : new PersonZones({ file: path.join(dir, "timezones.json") });
    // someone's own zone, else the zone of the place they saved for the weather (chat-games), else nothing
    const zoneOf = (n) => zones?.get(n) || (() => { try { return validZone(globalThis[Symbol.for("openclaw.chat-games.placeZone")]?.(n)); } catch { return ""; } })() || "";
    // for other plugins: time zones by nick
    globalThis[ZONES_API] = {
      zoneOf, own: (n) => zones?.get(n) || "",
      set: (o) => (zones ? zones.set(o) : { ok: false, message: "Time zones are switched off." }),
      clear: (n) => zones?.forgetNick(n) || "",
      describe: (n, asker) => {
        const z = zoneOf(n);
        if (!z) return { ok: false, message: `I don't know ${n}'s time zone. They can set it with their place or zone.` };
        const t = Date.now(), base = zoneOf(asker) || tz;
        const d = offsetMinutes(z, t) - offsetMinutes(base, t), h = Math.floor(Math.abs(d) / 60), m = Math.abs(d) % 60;
        const rel = low(n) === low(asker) || !asker ? "" : d ? `, ${[h ? `${h} hour${h === 1 ? "" : "s"}` : "", m ? `${m} minutes` : ""].filter(Boolean).join(" ")} ${d > 0 ? "ahead of" : "behind"} ${zoneOf(asker) ? "you" : `${base} time`}` : ", the same time as you";
        return { ok: true, zone: z, own: Boolean(zones?.get(n)), message: `It's ${localTime(z, t)} for ${n} (${z}${rel}).` };
      },
    };
    const more = cfg.longReplies?.enabled === false ? null
      : new MoreBuffer({ maxChars: cfg.longReplies?.maxChars ?? 650, keepMinutes: cfg.longReplies?.keepMinutes ?? 15 });
    // How each person likes long answers: "more" (the first part, then say more) or "lines" (all of it
    // as several short lines, like a story reply). Their own choice (the long_replies tool) wins over
    // longReplies.linesFor, which wins over longReplies.style (default "lines").
    const logged = (n, text) => (optedOut(n) ? "(not logged)" : JSON.stringify(text)); // what goes in the server's own log
    const forgetStyle = (n) => {
      const all = readStyles();
      if (!(low(n) in all)) return null;
      delete all[low(n)];
      fs.writeFileSync(`${styleFile}.tmp`, JSON.stringify(all, null, 1), { mode: 0o600 });
      fs.renameSync(`${styleFile}.tmp`, styleFile);
      return "long-reply setting";
    };
    const styleFile = path.join(dir, "replystyle.json");
    const readStyles = () => { try { return JSON.parse(fs.readFileSync(styleFile, "utf8")); } catch { return {}; } };
    const linesFor = new Set((cfg.longReplies?.linesFor ?? []).map((n) => String(n).toLowerCase()));
    const replyStyle = (n) => readStyles()[String(n ?? "").toLowerCase()] ?? (linesFor.has(String(n ?? "").toLowerCase()) ? "lines" : cfg.longReplies?.style === "more" ? "more" : "lines");
    const setReplyStyle = (n, style) => {
      const all = readStyles();
      all[String(n).toLowerCase()] = style;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${styleFile}.tmp`, JSON.stringify(all, null, 1), { mode: 0o600 });
      fs.renameSync(`${styleFile}.tmp`, styleFile);
    };
    const peers = cfg.honcho?.enabled ? new PeerSync({ file: cfg.honcho.peersFile || path.join(os.homedir(), ".honcho", "openclaw-peers.json"), ownerMasks: owners }) : null;
    // Honcho's address and workspace default to the openclaw-honcho plugin's own settings.
    const honchoMem = (() => {
      if (!peers || cfg.honcho?.forgetFacts === false) return null;
      const hp = api.runtime?.config?.current?.()?.plugins?.entries?.["openclaw-honcho"]?.config ?? {};
      let apiKey = hp.apiKey;
      if (!apiKey && cfg.honcho?.apiKeyFile) try { apiKey = fs.readFileSync(String(cfg.honcho.apiKeyFile).replace(/^~(?=[/]|$)/, os.homedir()), "utf8").trim(); } catch {}
      return new HonchoMemory({ url: cfg.honcho?.url || hp.baseUrl || "http://127.0.0.1:8000", workspace: cfg.honcho?.workspace || hp.workspaceId || "openclaw", apiKey });
    })();
    // Channel lines that don't reach the bot go to Honcho too (honcho.channelLines, default on), so
    // it learns about people from everything they say here. A reload hands over what's waiting.
    try { globalThis[HONCHO_FEED]?.flush?.(); globalThis[HONCHO_FEED]?.stop?.(); } catch {}
    globalThis[HONCHO_FEED] = null;
    const feed = honchoMem && cfg.honcho?.channelLines !== false ? new ChannelFeed({
      memory: honchoMem, agentPeer: cfg.honcho?.agentPeer || "agent-main", log,
      noisePatterns: [...NOISE_PATTERNS, ...(api.runtime?.config?.current?.()?.plugins?.entries?.["openclaw-honcho"]?.config?.noisePatterns ?? [])],
    }) : null;
    globalThis[HONCHO_FEED] = feed;
    const deliveries = globalThis[GATE_STATE].deliveries; // chan -> Set of nicks with messages waiting, who just spoke
    const timers = Symbol.for(`openclaw.${ID}.timers`);
    for (const t of globalThis[timers] ?? []) clearInterval(t);
    globalThis[timers] = [];
    const every = (ms, fn) => { const t = setInterval(() => { try { fn(); } catch (e) { log.warn?.(`${ID}: ${e}`); } }, ms); t.unref?.(); globalThis[timers].push(t); };
    if (chanlog) every(6 * 3_600_000, () => { chanlog.prune(); linkvec?.prune(chanlog.linkKeys()); });

    // ---------- helper nick ----------
    const H = cfg.helper ?? {};
    const BOT_MODE = String(cfg.botMode ?? "+B").replace(/[\s\0]+/g, "");
    const helperMode = H.mode || (H.nick ? "visit" : "off"); // off | visit | linger | always
    const helperNick = H.nick || "helper";
    if (helperMode !== "off") gate.addIgnore(helperNick), gate.addIgnore(`${helperNick}_*`);
    const helperChans = () => (H.channels?.length ? H.channels : ircConf().channels ?? []).map(String);
    const nsPass = (() => { try { return H.nickservPasswordFile ? fs.readFileSync(String(H.nickservPasswordFile).replace(/^~(?=[/]|$)/, os.homedir()), "utf8").trim() : undefined; } catch { return undefined; } })();
    const presence = new Presence({ file: path.join(dir, "presence.json") });
    presence.optedOut = gate.optedOut = optedOut;
    gate.peopleIn = (chan) => { presence.refresh(); return [...(presence.chans.get(String(chan ?? "").toLowerCase())?.members.values() ?? [])].map((m) => m.nick); };
    const greeter = new Greeter({ file: path.join(dir, "greet.json"), minAwayHours: cfg.greet?.minAwayHours, perPersonHours: cfg.greet?.perPersonHours });
    let client = null, idleTimer = null;
    // A plugin reload must not leave the previous helper connection running.
    try { globalThis[HELPER_CLIENT]?.stop?.("be right back"); } catch {}
    globalThis[HELPER_CLIENT] = null;
    const startClient = (chans) => {
      const c = ircConf();
      if (!client) {
        client = new IrcClient({ host: H.host || c.host, port: H.port || c.port, tls: (H.tls ?? c.tls) !== false, nick: helperNick,
          username: "helper", realname: `${nick || "bot"}'s helper`, nickservPassword: nsPass, channels: chans, userModes: BOT_MODE });
        wirePresence(client);
        client.start();
        globalThis[HELPER_CLIENT] = client;
      } else for (const ch of chans) client.join(ch);
      return client;
    };
    const stopClient = (reason) => {
      if (!client) return;
      client.stop(reason);
      client = null;
      globalThis[HELPER_CLIENT] = null;
      presence.reset();
    };
    // Other plugins can keep the helper in a channel for a while (a game in progress), and let it go
    // when they're done. In visit and linger modes it leaves as soon as nothing holds it.
    const holds = new Map(); // id -> { chan, t }
    const releaseIfFree = (reason) => {
      if (holds.size || helperMode === "always") return;
      if (helperMode === "visit") stopClient(reason);
      else if (helperMode === "linger") {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => stopClient("bye for now"), (H.lingerMinutes ?? 10) * 60_000);
        idleTimer.unref?.();
      }
    };
    globalThis[HELPER_STAY] = {
      stay: async (id, chan) => {
        holds.set(id, { chan, t: Date.now() });
        // the bot sends for itself in its own channels: nobody else needs to come in
        if (sendAsBot && liveBot() && botChannels().includes(low(chan))) return;
        if (helperMode === "off") { holds.delete(id); throw new Error("the helper nick is off (helper.mode)"); }
        clearTimeout(idleTimer);
        const cl = startClient([chan]);
        await waitReady(cl, [chan]);
      },
      touch: (id) => { const h = holds.get(id); if (h) h.t = Date.now(); },
      leave: (id, reason = "bye") => { if (holds.delete(id)) { log.info?.(`${ID}: helper released by ${id}`); releaseIfFree(reason); } },
      held: (id) => holds.has(id),
    };
    const waitReady = (cl, chans, ms = 20_000) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = setInterval(() => {
        if (cl.registered && chans.every((ch) => cl.inChannel(ch))) { clearInterval(tick); resolve(); }
        else if (Date.now() - t0 > ms) { clearInterval(tick); reject(new Error("helper couldn't connect or join in time")); }
      }, 200);
    });
    // ---------- sending as the bot itself ----------
    // With the local IRC live-send patch (scripts/irc-live-send.mjs), the bot's own live connection
    // has a raw line sender, so reminders, reports, game tiles and the like come from the bot's
    // nick, with NOTICEs and colors intact. The helper nick is the fallback (and the only way to
    // reach owners while the bot itself is disconnected). helper.sendAs: "helper" turns this off.
    const sendAsBot = H.sendAs !== "helper";
    const liveBot = () => {
      const reg = globalThis[Symbol.for("openclaw.irc.liveClients")];
      const c = reg?.get(cfg.accountId || "default") ?? (reg?.size === 1 ? [...reg.values()][0] : null);
      return c && typeof c.__sendLine === "function" && c.isReady?.() ? c : null;
    };
    // Mark the bot's own live connection as a bot (user mode +B by default) once per connection:
    // checked now and every 15s, so a reconnect gets it again. A plugin reload sets it once more,
    // which is harmless.
    const moded = new WeakSet();
    const markBot = () => {
      const c = liveBot();
      if (!BOT_MODE || !c || moded.has(c)) return;
      moded.add(c);
      const me = String(c.nick ?? c.currentNick ?? c.getNick?.() ?? ircConf().nick ?? "").replace(/[\s\0]+/g, "");
      if (!me) return;
      try { c.__sendLine(`MODE ${me} ${BOT_MODE}`); log.info?.(`${ID}: set ${BOT_MODE} on ${me}`); }
      catch (e) { moded.delete(c); log.warn?.(`${ID}: couldn't set ${BOT_MODE}: ${e.message}`); }
    };
    // After a dropped connection OpenClaw reconnects at once, and while the old connection still
    // holds the nick (until the server times it out) it settles for a fallback like "Juniper_" and
    // keeps it. It identified to NickServ as the fallback nick, which doesn't log in to the real
    // account, so taking the nick back bare gets it renamed to a Guest nick for not identifying.
    // So, at most once a minute while on a fallback: log in to the account by name, ghost the old
    // connection, then take the nick, and identify once more when it's ours.
    let reclaimAt = 0;
    const nickservPassword = () => {
      const ns = ircConf().nickserv ?? {};
      if (ns.enabled === false) return "";
      if (ns.password) return String(ns.password).trim();
      try { return ns.passwordFile ? fs.readFileSync(String(ns.passwordFile).replace(/^~(?=[/]|$)/, os.homedir()), "utf8").trim() : ""; } catch { return ""; }
    };
    const reclaimNick = () => {
      const c = liveBot();
      const cur = String(c?.nick ?? "").trim();
      if (!c || !nick || !cur || low(cur) === low(nick) || Date.now() - reclaimAt < 60_000) return;
      reclaimAt = Date.now();
      const ns = ircConf().nickserv?.service || "NickServ";
      const pw = nickservPassword();
      try {
        if (pw) {
          c.__sendLine(`PRIVMSG ${ns} :IDENTIFY ${nick} ${pw}`);
          c.__sendLine(`PRIVMSG ${ns} :GHOST ${nick}`);
        }
        setTimeout(() => {
          try {
            c.__sendLine(`NICK ${nick}`);
            log.info?.(`${ID}: on fallback nick ${cur}; asking for ${nick} back${pw ? " (identified to its account first)" : ""}`);
            if (pw) setTimeout(() => { try { if (low(String(c.nick ?? "")) === low(nick)) c.__sendLine(`PRIVMSG ${ns} :IDENTIFY ${pw}`); } catch {} }, 4000).unref?.();
          } catch (e) { log.warn?.(`${ID}: couldn't ask for ${nick} back: ${e.message}`); }
        }, pw ? 3000 : 0).unref?.();
      } catch (e) { log.warn?.(`${ID}: couldn't ask for ${nick} back: ${e.message}`); }
    };
    // The bot's own channel status, from its own connection (needs scripts/irc-line-hook.mjs): asks
    // for each channel's member list when it first hooks a connection, then follows mode changes.
    const selfOps = new SelfOps({ onChange: (chan, op) => log.info?.(`${ID}: ${op ? "I'm an operator" : "I'm not an operator"} in ${chan}`) });
    const HOOK_OFF = Symbol.for("openclaw.irc-enhancements.lineHookOff");
    try { globalThis[HOOK_OFF]?.(); } catch {} // a reload drops the previous listener
    globalThis[HOOK_OFF] = null;
    let hookedClient = null;
    // After a game kick, what the server says back for 10 seconds: the kick itself (it worked), or an
    // error numeric or server notice (it was refused, and why). Servers refuse some kicks quietly.
    let kickWatch = null; // { chan, nick, until, done }
    const watchKick = (l) => {
      const w = kickWatch;
      if (!w || w.done) return;
      if (Date.now() > w.until) { kickWatch = null; log.warn?.(`${ID}: game kick of ${w.nick} in ${w.chan}: no answer from the server`); return; }
      const cmd = String(l?.command ?? "").toUpperCase(), p = l?.params ?? [];
      const text = [...p.slice(1), l?.trailing ?? ""].join(" ").trim().slice(0, 200);
      if (cmd === "KICK" && low(p[0]) === low(w.chan) && low(p[1]) === low(w.nick)) { w.done = true; log.info?.(`${ID}: game kick of ${w.nick} in ${w.chan}: the server did it`); return; }
      const serverNotice = cmd === "NOTICE" && !String(l?.prefix ?? "").includes("!");
      if ((/^[4-9]\d\d$/.test(cmd) && (text.toLowerCase().includes(low(w.chan)) || text.toLowerCase().includes(low(w.nick)))) || (serverNotice && /kick/i.test(text))) {
        w.done = true; log.warn?.(`${ID}: game kick of ${w.nick} in ${w.chan} refused by the server: ${cmd} ${text}`);
      }
    };
    const hookBot = () => {
      const c = liveBot();
      if (!c || c === hookedClient || typeof c.__onLine !== "function") return;
      try { globalThis[HOOK_OFF]?.(); } catch {}
      hookedClient = c;
      selfOps.reset();
      presence.reset();
      // each listener on its own: one that throws doesn't keep the others from the line
      let hookErrors = 0;
      const guarded = (what, f) => { try { f(); } catch (e) { if (hookErrors++ < 5) log.warn?.(`${ID}: ${what} failed on a line: ${e?.stack ?? e}`); } };
      globalThis[HOOK_OFF] = c.__onLine((line, me) => {
        guarded("channel status", () => selfOps.line(line, me));
        guarded("kick watch", () => watchKick(line));
        guarded("presence", () => livePresence(line, me));
      });
      for (const ch of botChannels()) { try { c.__sendLine(`NAMES ${ch}`); } catch {} }
      log.info?.(`${ID}: following my own channel status`);
    };
    // Joins, parts, quits and nick changes as the bot's own connection sees them: the presence
    // record (irc_seen, irc_joins, irc_who, who may message the bot) and greetings for people who
    // come back after a while, or are new, said by the bot in its own voice a little after they join.
    const pendingGreets = new Map(); // "chan\0nick" -> timer
    const greetKey = (chan, n) => `${low(chan)}\u0000${low(n)}`;
    function livePresence(line, me) {
      let ev;
      try { ev = feedPresence(presence, line, me, { prefixes: selfOps.prefixes, modesOf: (c, n) => selfOps.memberModes(c, n) }); }
      catch (e) { log.warn?.(`${ID}: presence from a ${line?.command} line failed: ${e?.stack ?? e}`); return; }
      if (String(line?.command) === "366" && line.params?.[1]) log.info?.(`${ID}: ${presence.here(line.params[1]).length} people in ${line.params[1]}`);
      if (!ev) return;
      if (ev.kind === "join" && !ev.self) {
        // other plugins (chat-games' add-ons) hear about joins too
        const away = presence.lastLeft(ev.nick, ev.chan)?.t;
        for (const fn of (globalThis[JOIN_LISTENERS] instanceof Map ? globalThis[JOIN_LISTENERS] : new Map()).values()) {
          try { fn({ chan: ev.chan, nick: ev.nick, awayMs: away ? Date.now() - away : null, split: Boolean(ev.split) }); } catch (e) { log.warn?.(`${ID}: a join listener failed: ${e}`); }
        }
        maybeGreet(ev.chan, ev.nick);
      }
      else if (ev.kind === "quit") { privacy?.gone(ev.nick); greeter.quit(ev.nick, ev.split); for (const k of pendingGreets.keys()) if (k.endsWith(`\u0000${low(ev.nick)}`)) { clearTimeout(pendingGreets.get(k)); pendingGreets.delete(k); } }
      else if (ev.kind === "part" || ev.kind === "kick") { const k = greetKey(ev.chan, ev.nick); clearTimeout(pendingGreets.get(k)); pendingGreets.delete(k); }
      else if (ev.kind === "nick") { greeter.rename(ev.old, ev.nick); gate.renameNick(ev.old, ev.nick); privacy?.rename(ev.old, ev.nick, (n) => ownerNick(n) || Boolean(chanlog?.seen(n).found)); }
    }
    function maybeGreet(chan, who) {
      if (!botChannels().includes(low(chan))) return;
      greeter.joined(chan);
      if (!(greeter.channelOn(chan) ?? on(chan, "greet"))) return; // on unless switched off
      if (low(who) === low(nick) || (H.nick && low(who) === low(H.nick)) || gate.isIgnored(who) || optedOut(who) || /^Guest\d+$/i.test(who)) return;
      const d = greeter.decide({ chan, nick: who, lastLeftAt: presence.lastLeft(who, chan)?.t ?? null, lastSaidAt: chanlog?.lastSaidAt(who, chan) ?? null });
      log.info?.(`${ID}: ${who} joined ${chan}: ${d.greet ? `greeting them in ${GREET_DELAY / 1000}s` : `no greeting (${d.why})`}`);
      if (!d.greet) return;
      const k = greetKey(chan, who);
      clearTimeout(pendingGreets.get(k));
      const t = setTimeout(() => { pendingGreets.delete(k); sendGreet(chan, who, d, Date.now() - GREET_DELAY); }, GREET_DELAY);
      t.unref?.();
      pendingGreets.set(k, t);
    }
    const GREET_DELAY = Math.max(5, cfg.greet?.delaySeconds ?? 25) * 1000;
    function sendGreet(chan, who, d, joinedAt) {
      if (!presence.isHere(chan, who)) return log.info?.(`${ID}: ${who} left ${chan} before the greeting`);
      if (quiet.blocks({ chan, isOwner: false, isOp: false })) return log.info?.(`${ID}: no greeting for ${who}: quiet in ${chan}`);
      // they spoke and the bot already answered them: that was the hello
      const said = chanlog?.lastSaidAt(who, chan) ?? 0, botSaid = chanlog?.lastSaidAt(nick, chan) ?? 0;
      if (said >= joinedAt && botSaid >= said) return log.info?.(`${ID}: no greeting for ${who}: already talking`);
      const voice = globalThis[Symbol.for("openclaw.chat-games.voice")];
      if (typeof voice !== "function") return log.info?.(`${ID}: no greeting for ${who}: nothing to say it with (the games plugin's voice)`);
      greeter.greetedNow(chan, who);
      const note = greeter.pref(who)?.note;
      const text = `[greet] ${who} just joined ${chan}` +
        (d.newcomer ? ", and you don't remember seeing them here in the last month. If you know them anyway, greet them like you do; if not, welcome them warmly."
          : ` after about ${awayWords(d.awayMs)} away. Welcome them back; if something's going on in the channel right now, you can tell them in a few words.`) +
        ` One short message under 200 characters, addressed to ${who} by nick, in your own voice and never the same way twice. Your usual rules about nicknames, endearments and sass hold;` +
        " nothing private, nothing about their health, and don't make up what they've been doing." +
        (note ? ` They asked to be greeted like this: ${note}.` : "") + " Don't call any tools.";
      Promise.resolve(voice(chan, text)).then((run) => log.info?.(`${ID}: greeting ${who} in ${chan}${run ? "" : " didn't start"}`))
        .catch((e) => log.warn?.(`${ID}: greeting ${who} failed: ${e}`));
    }
    const MARK_TIMER = Symbol.for("openclaw.irc-enhancements.botModeTimer");
    clearInterval(globalThis[MARK_TIMER]); // a reload replaces the previous watcher
    globalThis[MARK_TIMER] = null;
    setTimeout(() => { markBot(); reclaimNick(); hookBot(); }, 2000).unref?.();
    globalThis[MARK_TIMER] = setInterval(() => { markBot(); reclaimNick(); hookBot(); }, 15_000);
    globalThis[MARK_TIMER].unref?.();
    const botChannels = () => (ircConf().channels ?? []).map(low);
    // can the bot itself deliver all of these? (channels must be ones it sits in)
    // (and is in right now: after a kick, a line to the channel would go nowhere and still count as sent)
    const botIsIn = (chan) => !hookedClient || presence.isHere(chan, String(hookedClient.nick ?? hookedClient.currentNick ?? hookedClient.getNick?.() ?? nick));
    const botCanSend = (messages) => sendAsBot && liveBot() && messages.every((m) => !/^[#&]/.test(m.to) || (botChannels().includes(low(m.to)) && botIsIn(m.to)));
    // a gentle pace on the shared connection: 4 lines at once, then one every 700ms
    const botQueue = [];
    let botTokens = 4, botTimer = null;
    const pumpBot = () => {
      const bot = liveBot();
      while (bot && botTokens > 0 && botQueue.length) { try { bot.__sendLine(botQueue.shift()); } catch (e) { log.warn?.(`${ID}: send as bot failed: ${e.message}`); } botTokens--; }
      if (!botTimer && (botQueue.length || botTokens < 4)) {
        botTimer = setInterval(() => {
          botTokens = Math.min(4, botTokens + 1);
          const b = liveBot();
          while (b && botTokens > 0 && botQueue.length) { try { b.__sendLine(botQueue.shift()); } catch (e) { log.warn?.(`${ID}: send as bot failed: ${e.message}`); } botTokens--; }
          if (!botQueue.length && botTokens >= 4) { clearInterval(botTimer); botTimer = null; }
        }, 700);
        botTimer.unref?.();
      }
    };
    const botSend = (messages) => {
      for (const m of messages) {
        const text = String(m.text ?? "").replace(/[\r\n\0]+/g, " ").trim();
        const to = String(m.to ?? "").replace(/[\s\0]+/g, "");
        if (!text || !to) continue;
        for (const part of lineParts(text)) botQueue.push(`${m.notice ? "NOTICE" : "PRIVMSG"} ${to} :${part}`);
      }
      pumpBot();
    };

    // What was sent outside the bot's own turns (reminders, greetings, poll results) is recorded
    // where the bot will see it: channel lines in the channel log, and, for messages marked
    // `remember`, a note in the channel's conversation for its next turn ("you sent this").
    // Otherwise it has no idea it said anything ("your reminder is still on its way").
    const sessionByChan = new Map(); // chan -> the conversation's session key (seen on inbound lines)
    const plain = (s) => String(s ?? "").replace(/\u0003\d{0,2}(?:,\d{1,2})?|[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim();
    function noteSent(messages) {
      for (const m of messages) {
        const isChan = /^[#&]/.test(String(m.to));
        const text = plain(m.text).slice(0, 400);
        if (!text) continue;
        if (isChan && chanlog && on(m.to, "log")) chanlog.add({ chan: m.to, nick: nick || "bot", text });
        if (!m.remember || !isChan) continue; // a private one is never noted in a channel's conversation
        const home = isChan ? m.to : (H.defaultChannel || (ircConf().channels ?? [])[0] || "");
        // learned from inbound lines; until one arrives (just after a restart), the usual group session name
        const sessionKey = sessionByChan.get(low(home)) || (home ? `agent:${cfg.agentId || "main"}:irc:group:${low(home)}` : "");
        if (!sessionKey) continue;
        const what = isChan ? `You just said this in ${m.to}` : `You just sent ${m.to} a private ${m.notice ? "notice" : "message"}`;
        try { api.runtime?.system?.enqueueSystemEvent?.(`[sent by you] ${what}: "${text}"`, { sessionKey }); }
        catch (e) { log.warn?.(`${ID}: couldn't note a sent message for the bot: ${e?.message ?? e}`); }
      }
    }

    // Send for a plugin: messages [{ to, text, notice, remember }]. As the bot when it can, else the helper.
    const helperSend = async (messages) => {
      await sendForPlugin(messages);
      noteSent(messages);
    };
    const sendForPlugin = async (messages) => {
      if (botCanSend(messages)) { botSend(messages); return log.info?.(`${ID}: sent ${messages.length} message(s) as ${nick || "the bot"}`); }
      if (helperMode === "off") throw new Error("the helper nick is off (helper.mode) and the bot can't send this itself");
      const c = ircConf();
      if (helperMode === "visit" && !client) {
        const r = await sendIrcOnce({ host: H.host || c.host, port: H.port || c.port, tls: (H.tls ?? c.tls) !== false, nick: helperNick, username: "helper", realname: `${nick || "bot"}'s helper`, userModes: BOT_MODE, messages });
        return log.info?.(`${ID}: helper sent ${r.sent} message(s) as ${r.nick}`);
      }
      const chans = [...new Set(messages.map((m) => m.to).filter((t) => /^[#&]/.test(t)))];
      const cl = startClient(chans);
      await waitReady(cl, chans);
      for (const m of messages) cl.say(m.to, m.text, { notice: m.notice === true });
      if (helperMode === "linger" && !holds.size) releaseIfFree();
    };
    globalThis[HELPER_SEND] = helperSend; // other plugins (poll results...) can speak through the helper
    // Kicks for games, and nothing else. This is NOT a tool: the model can never call it, and no
    // message can ask for it. Only a game's own code (chat-games, when a bomb goes off on someone who
    // turned kicks on for themselves, in a channel where an owner switched them on) calls it, and it
    // still checks everything itself: one of the bot's channels, the bot is an operator there, a plain
    // nick that isn't the bot, a short reason, and at most one kick per channel every 20 seconds and per
    // person every 5 minutes.
    const kickedAt = new Map();
    globalThis[Symbol.for("openclaw.irc-enhancements.gameKick")] = ({ chan, nick: who, reason, game }) => {
      const c = String(chan ?? ""), n = String(who ?? "");
      if (!/^[#&][^\s,:\0]{1,49}$/.test(c) || !botChannels().includes(low(c))) return { ok: false, why: "not one of my channels" };
      if (!/^[A-Za-z0-9_\-\[\]\^{}|`]{1,30}$/.test(n) || low(n) === low(nick) || low(n) === low(helperNick ?? "")) return { ok: false, why: "not a nick I can kick" };
      if (!["bomb", "pukupine"].includes(game)) return { ok: false, why: "not a game that kicks" };
      // my own op status, from my own connection (the helper's view otherwise); their rank is the server's call
      const can = hookedClient ? selfOps.canKick(c) : null;
      if (can && !can.ok) return can;
      if (!can && !presence.isOp(c, nick)) return { ok: false, why: "I'm not an operator there" };
      const now = Date.now();
      if (now - (kickedAt.get(`chan ${low(c)}`) ?? 0) < 20_000 || now - (kickedAt.get(`nick ${low(n)}`) ?? 0) < 5 * 60_000) return { ok: false, why: "too soon" };
      const bot = liveBot();
      if (!bot) return { ok: false, why: "not connected" };
      kickedAt.set(`chan ${low(c)}`, now); kickedAt.set(`nick ${low(n)}`, now);
      // a short reason: control codes out, at most 100 bytes (cut on a whole character), so the whole
      // line stays far under IRC's 510 whatever the server's KICKLEN
      let why = String(reason ?? "Boom!").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() || "Boom!";
      const room = Math.min(100, 500 - Buffer.byteLength(`KICK ${c} ${n} :`, "utf8"));
      while (Buffer.byteLength(why, "utf8") > room) why = Array.from(why).slice(0, -1).join("");
      try {
        bot.__sendLine(`KICK ${c} ${n} :${why}`);
        kickWatch = { chan: c, nick: n, until: Date.now() + 10_000, done: false };
        setTimeout(() => watchKick({}), 10_500).unref?.();
        log.info?.(`${ID}: game kick (${game}) of ${n} in ${c}`); return { ok: true };
      }
      catch (e) { return { ok: false, why: e.message }; }
    };
    // other plugins can ask whether someone opted out of being logged (the swear jar leaves them out)
    globalThis[Symbol.for("openclaw.irc-enhancements.optedOut")] = (n) => optedOut(n);
    // and whether someone's in a channel right now, or has ever talked there (a hug can wait for them)
    globalThis[Symbol.for("openclaw.irc-enhancements.people")] = {
      here: (chan, n) => presence.isHere(chan, n),
      seen: (chan, n) => Boolean(chanlog?.lastSaidAt(n, chan)),
      // how they talk: a few of their own lines from there, for an impression ({ nick, lines } or null)
      sample: (chan, n, o) => (chanlog ? sampleLines(chanlog.lines, n, chan, o) : null),
    };
    // greetings on join, for a command of its own: each person's own switch and note
    globalThis[Symbol.for("openclaw.irc-enhancements.greeter")] = {
      on: (n, yes) => greeter.setOn(n, yes, n), note: (n, note) => greeter.setNote(n, note, n), pref: (n) => greeter.pref(n), channelOn: (chan) => greeter.channelOn(chan) ?? true,
    };
    // the IRC plugin's dm-guests patch asks: may this nick message me privately? Yes when they're in
    // one of my channels right now and not ignored (config dmGuests: false turns it off)
    globalThis[Symbol.for("openclaw.irc-enhancements.dmGuest")] = (n) => {
      // an owner's nick on a connection that isn't theirs would land in that owner's own private chat
      if (n && ownerNick(n)) { log.warn?.(`${ID}: private message from ${n} refused: an owner's nick, from an address that isn't on the owner list`); return false; }
      return cfg.dmGuests !== false && Boolean(n) && !gate.isIgnored(n) && !guard?.isBlocked?.(n) && botChannels().some((ch) => presence.isHere(ch, n));
    };
    // a local OpenClaw patch that didn't take (an update moved what it changes) only shows in a log
    // nobody reads: said once at startup, in the log and to reportTo
    setTimeout(() => {
      try {
        const f = path.join(os.homedir(), ".openclaw", "local-patches", "apply.log");
        const bad = fs.readFileSync(f, "utf8").split("\n").slice(-60).filter((l) => Date.now() - Date.parse(l.slice(0, 24)) < 4 * 60_000 &&
          /not touched|nothing written|nothing done|anchor .*(?:missing|not )|not found/i.test(l)).map((l) => l.slice(25));
        if (bad.length) { log.warn?.(`${ID}: ${bad.length} local patches didn't apply: ${bad.join(" | ").slice(0, 600)}`); report(`${bad.length} of my OpenClaw patches didn't apply at this start: ${[...new Set(bad.map((l) => l.split(":")[0]))].join(", ")}. Details are in apply.log.`); }
      } catch { /* no log, no patches */ }
    }, 90_000).unref?.();
    const report = (text) => { if ((cfg.reportTo ?? []).length && helperMode !== "off") helperSend(cfg.reportTo.map((to) => ({ to, text }))).catch(() => {}); };

    // Presence (needs the helper in the channel: mode "always", or while lingering).
    const absentSince = new Map();
    const welcomed = new Map();
    function wirePresence(cl) {
      cl.on("names", (e) => { if (!hookedClient) ((e) => presence.names(e.chan, e.list))(e); });
      cl.on("topic", (e) => { if (!hookedClient) ((e) => presence.topic(e))(e); });
      cl.on("mode", (e) => { if (!hookedClient) ((e) => presence.mode(e))(e); });
      cl.on("join", (e) => {
        if (hookedClient) return; // the bot's own connection keeps presence (and greets)
        presence.join(e);
        if (e.self || low(e.nick) === low(nick) || gate.isIgnored(e.nick)) return;
        const w = chanCfg(e.chan).welcome;
        const key = `${low(e.chan)}\u0000${low(e.nick)}`;
        if (w && Date.now() - (welcomed.get(key) ?? 0) > 86_400_000) {
          welcomed.set(key, Date.now());
          cl.say(e.chan, String(w === true ? `Welcome, {nick}!` : w).replace(/\{nick\}/g, e.nick));
        }
      });
      cl.on("part", (e) => { if (!hookedClient) ((e) => presence.part(e))(e); });
      cl.on("quit", (e) => { if (!hookedClient) ((e) => presence.quit(e))(e); });
      cl.on("nick", (e) => {
        if (!hookedClient) { presence.nick(e); gate.renameNick(e.old, e.new); }
        if (peers && e.user && e.host && !optedOut(e.new)) try { peers.ensure([`${e.new}!${e.user}@${e.host}`]); } catch {}
      });
      cl.on("kick", (e) => {
        if (!hookedClient) presence.kick(e);
        if (low(e.nick) === low(nick)) {
          report(`${nick} was kicked from ${e.chan} by ${e.by}${e.reason ? ` (${e.reason})` : ""}.${cfg.kickRecovery?.rejoin ? " Reconnecting it." : ""}`);
          if (cfg.kickRecovery?.rejoin) setTimeout(restartIrc, 20_000);
        }
      });
      cl.on("disconnected", () => { if (!hookedClient) presence.reset(); });
      cl.on("error", (e) => log.warn?.(`${ID}: helper connection: ${e.message ?? e}`));
      cl.on("message", (e) => { if (e.private) privateCommand(e).catch((err) => log.warn?.(`${ID}: private command failed: ${err}`)); });
    }
    // OpenClaw has no rejoin; a change under channels.irc restarts its IRC connection.
    const ocBin = cfg.openclawBin || (fs.existsSync(path.join(os.homedir(), ".local", "bin", "openclaw")) ? path.join(os.homedir(), ".local", "bin", "openclaw") : "openclaw");
    function restartIrc() {
      execFile(ocBin, ["config", "set", "channels.irc.name", `IRC ${new Date().toISOString().slice(0, 19)}`], { timeout: 60_000 },
        (err) => log.info?.(`${ID}: IRC reconnect ${err ? `failed: ${err.message}` : "requested"}`));
    }
    if (helperMode === "always") {
      startClient(helperChans());
      every(30_000, () => {
        // Is the bot itself in each channel the helper is in?
        if (!client?.registered || !nick) return;
        for (const ch of helperChans()) {
          if (!client.inChannel(ch)) continue;
          if (presence.isHere(ch, nick)) { if (absentSince.get(low(ch)) === "alerted") report(`${nick} is back in ${ch}.`); absentSince.delete(low(ch)); continue; }
          const since = absentSince.get(low(ch));
          if (!since) absentSince.set(low(ch), Date.now());
          else if (since !== "alerted" && Date.now() - since > (cfg.kickRecovery?.absentMinutes ?? 3) * 60_000) {
            absentSince.set(low(ch), "alerted");
            report(`${nick} isn't in ${ch} (for ${cfg.kickRecovery?.absentMinutes ?? 3}+ minutes).${cfg.kickRecovery?.rejoin ? " Reconnecting it." : ""}`);
            if (cfg.kickRecovery?.rejoin) restartIrc();
          }
        }
      });
    }
    // the copy following the connection saves who's where every few seconds; others read it
    every(5_000, () => { if (hookedClient && presence.dirty) { presence.dirty = false; try { presence.save(); } catch (e) { log.warn?.(`${ID}: saving presence failed: ${e.message}`); } } });

    // Private messages to the helper: privacy commands anyone can use without the bot.
    async function privateCommand(e) {
      const t = low(e.text).trim().replace(/[.!?]+$/, "");
      const say = (text) => client?.say(e.nick, text, { notice: true });
      if (!privacy) return say("Privacy controls are off here.");
      if (/^(privacy|help|what do you keep)/.test(t)) return say(POLICY(cfg.log?.days ?? 30, feed ? "I also use Honcho memory, which learns facts about people from what they say in the channel; forgetting someone deletes those too. " : ""));
      const sender = `${e.nick}!${e.user}@${e.host}`;
      if (/^(don'?t|do not) (log|remember) me|^opt ?out|^forget me/.test(t) && !mayForget(e.nick, sender)) return say("That nick belongs to an owner; only they can do that, from their own connection.");
      if (/^(don'?t|do not) (log|remember) me|^opt ?out/.test(t)) { privacy.optOut(e.nick); const done = await forgetAll(e.nick); return say(`Done: I won't log or remember you, and I've cleared ${done.join("; ") || "nothing"}.`); }
      if (/^(log|remember) me( again)?|^opt ?in/.test(t)) { privacy.optIn(e.nick); return say("Okay, normal logging again."); }
      if (/^forget me/.test(t)) { const done = await forgetAll(e.nick); return say(`Cleared ${done.join("; ") || "nothing (I had nothing)"}.`); }
      return say(`I'm ${nick || "the bot"}'s helper. Private commands: privacy, don't log me, log me again, forget me.`);
    }

    // ---------- reminders, birthdays, reports (through the helper) ----------
    const reminders = helperMode === "off" ? null : new Reminders({ file: path.join(dir, "reminders.json"), channel: H.defaultChannel || "", timeZone: tz, botNick: sendAsBot ? "I" : helperNick,
      // a private one waits (and is tried again) while the person isn't around to get it
      send: (list) => {
        const gone = hookedClient && list.find((m) => !/^[#&]/.test(m.to) && !botChannels().some((c) => presence.isHere(c, m.to)));
        if (gone) throw new Error(`${gone.to} isn't here right now`);
        return helperSend(list);
      }, maxPerPerson: H.maxRemindersPerPerson ?? 3, maxDays: H.maxReminderDays ?? 7 });
    const birthdays = helperMode === "off" ? null : new Birthdays({ file: path.join(dir, "birthdays.json"), defaultZone: tz, defaultChan: H.defaultChannel || "", hour: H.birthdayHour ?? 9, zoneFor: zoneOf });
    // the games plugin's birthday command uses these (people set their own; their saved time zone)
    if (birthdays) globalThis[Symbol.for("openclaw.irc-enhancements.birthdays")] = {
      set: (o) => birthdays.set({ ...o, timeZone: o?.timeZone || zoneOf(o?.nick || o?.by) || undefined }),
      forget: (o) => birthdays.forget(o), get: (n) => birthdays.get(n), upcoming: (o) => birthdays.upcoming(o),
    };
    const ops = new Ops({
      file: path.join(dir, "ops.json"), reportTo: cfg.reportTo ?? [], send: (m) => helperSend(m), timeZone: tz, botNick: nick || "The bot",
      downAlertMs: (cfg.reports?.disconnectAlertMinutes ?? 5) * 60_000, reportHour: cfg.reports?.hour ?? 9,
      status: () => new Promise((resolve, reject) => execFile(ocBin, ["channels", "status", "--json"], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
        if (err && !out) return reject(err);
        try { resolve({ connected: JSON.parse(String(out).slice(String(out).indexOf("{")))?.channels?.irc?.connected }); } catch (x) { reject(x); }
      })),
      usage: async () => {
        const key = process.env.OPENROUTER_API_KEY;
        if (!key || cfg.reports?.spend === false) return null;
        const res = await fetch("https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
        return res.ok ? (await res.json())?.data : null;
      },
    });
    let ticks = 0;
    if (helperMode !== "off") every(15_000, async () => {
      ticks++;
      // a hold nobody refreshed in a while (a game abandoned mid-way) lets the helper go
      for (const [id, h] of holds) if (Date.now() - h.t > (H.holdMinutes ?? 40) * 60_000) { holds.delete(id); log.info?.(`${ID}: helper hold ${id} expired`); releaseIfFree("bye for now"); }
      reminders.tick().catch((e) => log.warn?.(`${ID}: reminder tick failed: ${e}`));
      // a birthday greeting waits until they've said something in the channel that day (when the
      // games plugin can tell), then comes in the bot's own voice, with the stock line as a fallback
      const around = globalThis[Symbol.for("openclaw.chat-games.around")];
      const voice = globalThis[Symbol.for("openclaw.chat-games.voice")];
      const greet = birthdays.due((b) => b.chan && on(b.chan, "birthdays") && !quiet.blocks({ chan: b.chan }) && !optedOut(b.nick) && (typeof around !== "function" || around(b.chan, b.nick, 30 * 60_000)));
      for (const b of greet) {
        if (typeof voice === "function") voice(b.chan, `[birthday] It's ${b.nick}'s birthday today, and they're in the channel. Wish them a happy birthday in your own voice, ` +
          `warm and short, one message under 350 characters that includes this line word for word: "${b.text}" Don't call any tools.`, b.text)
          .then(() => birthdays.greeted(b)).catch((e) => log.warn?.(`${ID}: birthday greeting failed: ${e}`));
        else helperSend([{ to: b.chan, text: b.text, remember: true }]).then(() => birthdays.greeted(b)).catch((e) => log.warn?.(`${ID}: birthday greeting failed: ${e}`));
      }
      if (ticks % 8 === 0 && (cfg.reportTo ?? []).length) {
        if (cfg.reports?.disconnects !== false) ops.checkConnection().catch(() => {});
        ops.dailyReport().catch(() => {});
      }
    });

    // An owner's nick can only be forgotten by that owner (from their own mask) or another owner.
    const ownerNick = (n) => owners.some((m) => low(String(m).split("!")[0]) === low(n));
    const mayForget = (target, senderId) => !ownerNick(target) || isOwnerMask(senderId);
    async function forgetAll(who) {
      const honchoIds = peers ? peers.peerIdsOf(who) : []; // before the mapping is removed
      feed?.drop(honchoIds);
      const done = privacy.forgetEverywhere(who, [
        (n) => { const r = chanlog?.forgetNick(n); if (chanlog) linkvec?.prune(chanlog.linkKeys()); return r; }, (n) => reminders?.forgetNick(n), (n) => birthdays?.forgetNick(n), (n) => peers?.forgetNick(n),
        (n) => zones?.forgetNick(n), (n) => greeter.forgetNick(n), (n) => presence.forgetNick(n), (n) => forgetStyle(n), (n) => gate.forgetNick(n),
        (n) => { for (const set of deliveries.values()) set.delete(low(n)); return null; },
      ]);
      if (honchoMem && honchoIds.length) {
        try {
          const r = await honchoMem.forgetPeers(honchoIds);
          if (r.deleted) done.push(`${r.deleted} Honcho fact${r.deleted === 1 ? "" : "s"}`);
          if (r.failed) report(`Forgetting ${who}: ${r.failed} Honcho facts could not be deleted; run honcho-forget for ${honchoIds.join(", ")}.`);
          log.info?.(`${ID}: forgot ${who} in Honcho (${honchoIds.join(", ")}): ${r.deleted} deleted, ${r.failed} failed`);
        } catch (e) {
          log.warn?.(`${ID}: Honcho forget for ${who} failed: ${e}`);
          report(`Forgetting ${who}: Honcho couldn't be reached (${e.message}); run honcho-forget for ${honchoIds.join(", ")}.`);
        }
      }
      return done;
    }

    // ---------- inbound lines ----------
    async function passThrough(line) {
      const reg = globalThis[PASS];
      if (!(reg instanceof Map)) return null;
      for (const [id, fn] of reg) {
        // true lets the line through; a string also adds a note for the model; { reply } answers it directly
        try {
          const r = await fn(line); // may be a promise (a command that fetches something)
          if (r && typeof r === "object" && r.reply) return { id, reply: String(r.reply), note: "" };
          if (r && typeof r === "object" && r.silent) return { id, silent: true, note: "" }; // the plugin answered some other way
          if (r) return { id, note: typeof r === "string" ? r : "" };
        } catch (e) { log.warn?.(`${ID}: pass-through ${id} failed: ${e}`); }
      }
      return null;
    }
    // Lines from people with waiting messages always get through (so they can be delivered).
    (globalThis[PASS] ??= new Map()).set(`${ID}:tells`, ({ chan, nick: who }) => Boolean(deliveries.get(low(chan))?.has(low(who))));

    // other plugins can ask whether a channel is in quiet mode before starting something of their own
    globalThis[Symbol.for("openclaw.irc-enhancements.quiet")] = (chan) => Boolean(quiet.blocks({ chan }));
    const passingOn = new Map(); // chan -> { runId, at, list }: messages for someone, in a prompt but not out yet
    const privateCmds = new Map(); // nick -> times of their private `commands
    api.on("before_dispatch", async (event, ctx) => {
      if ((event.channel ?? ctx?.channelId) !== CHANNEL) return;
      const senderId = event.senderId ?? ctx?.senderId ?? "";
      const who = nickOf(senderId);
      if (!event.isGroup) {
        // a private `command for another plugin (a secret throw, a hidden prank): answered straight away
        const said = String(event.content ?? event.body ?? "");
        if (!who || gate.isIgnored(who)) return;
        const isOwner = isOwnerMask(senderId);
        if (isSlash(said) && isOwner) return; // (anyone else's counts toward the flood limits below)
        if (/^\s*[`!]privacy[.!?]*\s*$/i.test(said) && privacy) return { handled: true, text: POLICY(cfg.log?.days ?? 30, feed ? "I also use Honcho memory, which learns facts about people from what they say in the channel; forgetting someone deletes those too. " : "") };
        let r = null;
        if (/^\s*`[a-z]/i.test(said)) {
          // answered by the plugin itself, so no model run: a roomier limit than talking to the bot
          const t = Date.now(), times = (privateCmds.get(low(who)) ?? []).filter((x) => t - x < 60_000);
          if (!isOwner && times.length >= 20) { log.info?.(`${ID}: hold ${who} (private): too many commands a minute`); return { handled: true }; }
          privateCmds.set(low(who), [...times, t]);
          r = await passThrough({ chan: who, nick: who, senderId, text: said, botNick: nick });
          if (r?.reply) { log.info?.(`${ID}: private command from ${who} answered by ${r.id}`); return { handled: true, text: r.reply }; }
          if (r?.silent) return { handled: true };
        }
        // everything else is for the model: the same flood limits as the channel's
        const gd = guard?.inbound({ chan: `@${who}`, nick: who, isOwner });
        if (gd && !gd.ok) { log.info?.(`${ID}: hold ${who} (private): ${gd.reason}`); return { handled: true }; }
        const pk = event.sessionKey ?? ctx?.sessionKey;
        if (r?.note && pk) { if (!pending.has(pk)) pending.set(pk, []); pending.get(pk).push({ nick: who, followup: false, chan: "", note: r.note }); }
        return;
      }
      const chan = chanOf(ctx?.conversationId) || chanOf(event.sessionKey) || chanOf(ctx?.sessionKey) || "#?";
      const text = String(event.content ?? event.body ?? "");
      const key = event.sessionKey ?? ctx?.sessionKey ?? chan;
      if (/^[#&]/.test(chan) && key !== chan) sessionByChan.set(low(chan), key);
      const ignored = gate.isIgnored(who);
      const isCommand = isSlash(text);
      const owner = isOwnerMask(senderId);

      // A line the helper posted on another plugin's behalf to start a bot turn (a scheduled check):
      // OpenClaw only sends on the bot's live connection when it replies to a channel line, so the
      // helper provides the line. Only lines carrying a token a plugin registered count.
      if (helperMode !== "off" && (low(who) === low(helperNick) || low(who).startsWith(`${low(helperNick)}_`))) {
        const token = /\[check ([\w-]{4,40})\]/.exec(text)?.[1];
        const trig = token && globalThis[HELPER_TRIGGERS]?.get(token);
        if (trig && Date.now() < trig.expires) {
          globalThis[HELPER_TRIGGERS].delete(token);
          log.info?.(`${ID}: dispatch helper line for ${trig.id ?? token}`);
          if (!pending.has(key)) pending.set(key, []);
          pending.get(key).push({ nick: trig.for || who, followup: false, chan, note: trig.note || "" });
          return undefined;
        }
      }

      // record (log, karma, tells, Honcho identity) before deciding, so dropped lines count too
      if (who && !ignored && !optedOut(who)) {
        if (peers) try { peers.ensure([senderId]); } catch {}
        if (chanlog && !isCommand) {
          if (on(chan, "karma")) chanlog.karmaFromLine({ giver: who, text, botNick: nick });
          if (on(chan, "log")) chanlog.add({ chan, nick: who, text });
          // only when they are really around: not on an away/back auto-message or an "afk"/"night all" line
          if (on(chan, "tells") && chanlog.hasTells(who) && !notReallyAround(text)
            && !quiet.blocks({ chan, isOwner: owner, isOp: presence.isOp(chan, who) })) { // (not in quiet mode: it'd be held back and lost)
            // (taken from the file only when they go into a prompt, so a held line or a reload loses nothing)
            if (!deliveries.has(low(chan))) deliveries.set(low(chan), new Set());
            deliveries.get(low(chan)).add(low(who));
          }
        }
      }

      // "`privacy" (or "!privacy") in the channel: the policy, straight away. Checked before the game
      // plugins' pass-through, which claims every `command and would call this one unknown.
      if (privacy && !ignored && /^\s*[`!]privacy[.!?]*\s*$/i.test(text)
        && !quiet.blocks({ chan, isOwner: owner, isOp: presence.isOp(chan, who) })) {
        log.info?.(`${ID}: privacy policy for ${who} in ${chan}`);
        return { handled: true, text: `${who}: ${POLICY(cfg.log?.days ?? 30, feed ? "I also use Honcho memory, which learns facts about people from what they say in the channel; forgetting someone deletes those too. " : "")}` };
      }

      // "`slap nick": a real /me slap, straight away without asking the model ("slap" feature)
      // needs real /me actions (scripts/irc-actions.mjs): on by default only when that patch is in
      const slapOn = cfg.slap?.enabled ?? globalThis[Symbol.for("openclaw.irc.actionsPatched")] === true;
      const slapM = !ignored && slapOn && on(chan, "slap") ? SLAP_RE.exec(text) : null;
      if (slapM && !quiet.blocks({ chan, isOwner: owner, isOp: presence.isOp(chan, who) })) {
        if (!slaps.allow(chan, who)) { log.info?.(`${ID}: slap from ${who} in ${chan} held: too soon`); return { handled: true }; }
        log.info?.(`${ID}: slap from ${who} in ${chan}`);
        // the bot picks the weapon itself: straight to the model with a note, past the gate
        if (!pending.has(key)) pending.set(key, []);
        pending.get(key).push({ nick: who, followup: false, chan, note: slapNote({ from: who, target: slapM[1], botNick: nick }) });
        return undefined;
      }

      // "more": the next part of a long answer, sent straight away without asking the model
      if (more && !ignored && !isCommand && on(chan, "longReplies") && more.has(chan) && more.isMoreRequest(text, nick)
        && !quiet.blocks({ chan, isOwner: owner, isOp: presence.isOp(chan, who) })) {
        const part = more.next(chan);
        if (part) { log.info?.(`${ID}: more for ${who} in ${chan}`); return { handled: true, text: part }; }
      }
      // "More. And also ...": send the waiting part now, then let the model answer the new bit
      // (otherwise its new answer would replace the waiting part and it'd be lost)
      let sentMore = false;
      if (more && !ignored && !isCommand && on(chan, "longReplies") && more.has(chan) && more.leadingMore(text, nick)
        && !quiet.blocks({ chan, isOwner: owner, isOp: presence.isOp(chan, who) })) {
        const part = more.next(chan);
        if (part) {
          try { await helperSend([{ to: chan, text: part }]); sentMore = true; log.info?.(`${ID}: more for ${who} in ${chan}, then their question`); }
          catch (e) { log.warn?.(`${ID}: couldn't send the next part: ${e?.message ?? e}`); }
        }
      }

      const d = gate.inbound({ nick: who, senderId, chan, text, now: Date.now() });
      let note = "";
      let followup = Boolean(d.followup);
      // Game answers, votes and the like get their plugin's note even when the line would have
      // passed anyway, so "happy" during a word game is a guess, not small talk.
      // (in quiet mode nothing gets played: the move would count without anyone hearing about it)
      const hushed = !isCommand && quiet.blocks({ chan, isOwner: owner, isOp: presence.isOp(chan, who) });
      // (a hush is a hush, and "Name: /new" is still a command: nothing else gets to let those through)
      const pass = !ignored && !isCommand && !hushed && !d.hush && d.reason !== "slash command from non-owner" ? await passThrough({ chan, nick: who, senderId, text, botNick: nick }) : null;
      if (!d.pass) {
        if (!pass) {
          if (d.logged || !ignored) log.info?.(`${ID}: skip ${who}: ${d.reason}: ${logged(who, text.slice(0, 160))}`); // every dropped line except from ignored nicks
          // the bot didn't get it, so Honcho won't either unless it's sent here
          if (feed && who && !ignored && !isCommand && !optedOut(who) && /^[#&]/.test(chan) && on(chan, "log")) {
            const peerId = peers.desired(senderId);
            if (peerId) feed.add({ chan, peerId, nick: who, text });
          }
          return { handled: true };
        }
        log.info?.(`${ID}: dispatch ${who} let through by ${pass.id}: ${logged(who, text.slice(0, 120))}`);
      } else if (pass && followup) {
        // a game line isn't a follow-up: no "is this for you?" doubt, and the follow-up slot is given back
        followup = false;
        gate.onSilence(who, chan);
        log.info?.(`${ID}: dispatch ${who} as ${pass.id} (not a follow-up): ${logged(who, text.slice(0, 120))}`);
      }
      if (pass) note = pass.note;
      if (sentMore) note = `${note ? `${note}\n\n` : ""}[more] The next part of your previous answer was just sent to the channel, so don't repeat it; answer only the new part of their message.`;
      // quiet modes and flood/loop protection apply to everything that would reach the bot
      if (!isCommand) {
        const q = quiet.blocks({ chan, isOwner: owner, isOp: presence.isOp(chan, who) });
        if (q) { log.info?.(`${ID}: hold ${who}: ${q}`); return { handled: true }; }
        // a game move the plugin already answered itself has been counted by the game: holding its
        // reply would leave the other player waiting for a turn they never hear about. No model run either.
        const gd = pass?.reply ? null : guard?.inbound({ chan, nick: who, isOwner: owner });
        if (gd && !gd.ok) {
          log.info?.(`${ID}: hold ${who}: ${gd.reason}`);
          if (gd.newlyBlocked) report(`Ignoring ${who} in ${chan} for ${cfg.guard?.loopBlockMinutes ?? 30} minutes: it looked like a bot loop.`);
          return { handled: true };
        }
      }
      // Playing a game or using a game command is talking with the bot: keep the person's follow-up
      // window open, so their next ordinary line ("ugh, I'm bad at this") reaches it too.
      if (pass && pass.id !== `${ID}:tells`) gate.openWindow({ nick: who, chan, now: Date.now() });
      // A plugin can answer a line itself (a game board, say): sent as the bot's reply, no model run.
      if (pass?.reply) {
        if (followup) gate.onSilence(who, chan);
        log.info?.(`${ID}: ${pass.id} answered ${who} directly`);
        return { handled: true, text: pass.reply };
      }
      if (pass?.silent) {
        if (followup) gate.onSilence(who, chan);
        log.info?.(`${ID}: ${pass.id} handled ${who}'s line itself`);
        return { handled: true };
      }
      // A quick second line from the same person is part of their first: fold it in, or hand it over as
      // background if the bot is already answering, instead of starting a second reply (lib/burst.js).
      if (!pass && !isCommand) {
        const b = bursts.decide({ chan, nick: who, direct: Boolean(d.direct), now: Date.now(),
          isWaiting: (x) => (pending.get(x.key) ?? []).includes(x.item) });
        if (b.action !== "dispatch") {
          if (b.action === "fold") b.data.item.note = `${b.data.item.note ? `${b.data.item.note}\n\n` : ""}[same person, a moment later] <${who}> ${text}`;
          else gate.addMissed({ chan, nick: who, text, now: Date.now() });
          if (followup) gate.onSilence(who, chan);
          if (feed && who && !optedOut(who) && /^[#&]/.test(chan) && on(chan, "log")) {
            const peerId = peers.desired(senderId);
            if (peerId) feed.add({ chan, peerId, nick: who, text });
          }
          log.info?.(`${ID}: ${b.action === "fold" ? "folded" : "held as background"} ${who}'s quick second line: ${logged(who, text.slice(0, 160))}`);
          return { handled: true };
        }
      }
      if (d.pass && !(pass && d.followup)) log.info?.(`${ID}: dispatch ${who} ${d.direct ? "direct" : d.reason}: ${logged(who, text.slice(0, 200))}`);
      lastAsker.set(low(chan), who);
      if (!pending.has(key)) pending.set(key, []);
      const item = { nick: who, followup, last: Boolean(followup && d.last), chan, note, named: d.reason === "named" && !pass && !isCommand && !note };
      pending.get(key).push(item);
      if (!pass && !isCommand) bursts.started({ chan, nick: who, now: Date.now(), data: { key, item } });
      return undefined;
    });

    // the "say my name to keep chatting" nudge: only on a last follow-up, and at most once per person
    // per nudgeGapMinutes (default 20); runs allowed to nudge, by runId
    const nudgedAt = new Map();
    const nudgeRuns = new Map();
    const nudgeGapMs = (Number(cfg.nudgeGapMinutes) || 20) * 60_000;
    // pet names only for the people config names (endearments: { only: ["nick"] })
    const pets = Array.isArray(cfg.endearments?.only) && cfg.endearments.only.length ? makeEndearments(cfg.endearments) : null;
    api.on("before_prompt_build", (event, ctx) => {
      if ((ctx?.channel ?? ctx?.messageProvider) !== CHANNEL) return;
      const key = ctx?.sessionKey;
      const items = (key && pending.get(key)) || [];
      if (key) pending.delete(key);
      const chan = items[0]?.chan || chanOf(key);
      const parts = [];
      const instr = chanCfg(chan).instructions;
      if (instr) parts.push(`[${chan} instructions] ${instr}`);
      const topic = presence.topicOf(chan);
      if (topic) parts.push(`[${chan}] Topic: ${topic}`);
      parts.push(`[local time] Your own date (not necessarily theirs): ${new Date().toLocaleDateString("en-US", { timeZone: cfg.timeZone || undefined, weekday: "long", month: "long", day: "numeric", year: "numeric" })}`);
      const zoned = [...new Set(items.map((i) => i.nick))].filter((n) => zoneOf(n));
      if (zoned.length) parts.push(`[local time] ${zoned.map((n) => `${n}: ${localTime(zoneOf(n))} (${zoneOf(n)})`).join("; ")}`);
      const missed = chan ? gate.takeMissed(chan) : [];
      if (missed.length) parts.push("Recent channel lines you were not tagged in (background only, don't answer them directly):\n" + missed.map((m) => `<${m.nick}> ${m.text}`).join("\n"));
      for (const n of new Set(items.map((i) => i.note).filter(Boolean))) parts.push(n);
      const waiting = deliveries.get(low(chan)) ?? new Set();
      const dl = items.filter((i) => waiting.delete(low(i.nick)) && !optedOut(i.nick)).map((i) => ({ nick: i.nick, tells: chanlog?.peekTells(i.nick) ?? [] })).filter((d) => d.tells.length);
      // kept until a reply really goes out (message_sending below): a failed or silent turn loses nothing
      if (dl.length) passingOn.set(low(chan), { runId: ctx?.runId ?? null, at: Date.now(), list: dl.flatMap((d) => d.tells) });
      for (const dv of dl) parts.push(`[messages for ${dv.nick}] Pass these on to ${dv.nick} now, in your own voice, saying who each is from:\n` + dv.tells.map((x) => `- from ${x.from} (${x.when}): ${x.msg}`).join("\n"));
      const named = [...new Set(items.filter((i) => i.named).map((i) => i.nick))];
      if (named.length) parts.push(`[follow-up] ${named.join(" and ")} said your name, so this one is for you: answer it.`);
      const fu = items.filter((i) => i.followup);
      if (fu.length) {
        const names = [...new Set(fu.map((i) => i.nick))];
        parts.push(`[follow-up] ${names.join(" and ")} didn't use your name this time; they were just talking with you. ` +
          "Decide: is this line talking TO you, or ABOUT you / to someone else? If it isn't for you, reply with exactly NO_REPLY. " +
          "Don't tell them to say your name unless a [last follow-up] note below asks you to.");
        // their last un-named line: a light nudge, so the window closing isn't a surprise
        const now = Date.now();
        const last = [...new Set(fu.filter((i) => i.last).map((i) => i.nick))].filter((n) => now - (nudgedAt.get(low(n)) ?? 0) > nudgeGapMs);
        if (last.length && cfg.followupNudge !== false && ctx?.runId) {
          for (const [r, v] of nudgeRuns) if (now - v.at > 10 * 60_000) nudgeRuns.delete(r);
          nudgeRuns.set(ctx.runId, { nicks: last, at: now });
          parts.push(`[last follow-up] That's the last line from ${last.join(" and ")} you'll get without your name for now. If you do reply, end with a very short, light nudge in your own voice that they can say your name to keep chatting (a few words, never the same wording twice). If you're replying NO_REPLY, add nothing.`);
        }
        if (ctx?.runId) runs.set(ctx.runId, { followupNicks: names, chan });
      }
      if (pets) { const tn = pets.note([...new Set((items.length ? items.map((i) => i.nick) : [privateWith({ sessionKey: ctx?.sessionKey })]).filter(Boolean))]); if (tn) parts.push(tn); } // last, where it's heeded most
      return parts.length ? { appendContext: parts.join("\n\n") } : undefined;
    });

    // OpenClaw's plan-completion check replaces a tool-using chat answer with its reply to a hidden
    // "continue unfinished work" prompt. Chat replies are final.
    if (cfg.finalizeReplies !== false) {
      api.on("before_agent_finalize", (event, ctx) => {
        const onIrc = (ctx?.channel ?? ctx?.messageProvider ?? ctx?.channelId) === CHANNEL || String(ctx?.sessionKey ?? "").includes(":irc:");
        return onIrc ? { action: "finalize", reason: "IRC chat replies are final" } : undefined;
      });
    }

    api.on("llm_output", (event) => {
      const info = runs.get(event.runId);
      if (!info) return;
      runs.delete(event.runId);
      const last = String(event.assistantTexts?.[event.assistantTexts.length - 1] ?? "").trim();
      if (isSilenceLeak(last)) for (const n of info.followupNicks) gate.onSilence(n, info.chan);
    });

    const recentSends = new Map();
    // the messages in a turn's prompt are done with once that turn's reply goes out
    function passedOn(chan, runId) {
      const w = passingOn.get(low(chan));
      if (!w || (w.runId && runId && w.runId !== runId)) return;
      passingOn.delete(low(chan));
      if (Date.now() - w.at < 5 * 60_000) chanlog?.dropTells(w.list);
    }
    // the game text a reply was carrying, when the reply itself can't be used ("" when there wasn't any)
    const gameTextFor = (o) => {
      const fixers = globalThis[OUTGOING_FIXERS];
      if (fixers instanceof Map) for (const [id, fn] of fixers) {
        try { const t = fn.gameText?.(o); if (t) return String(t); } catch (e) { log.warn?.(`${ID}: ${id} couldn't give its game text: ${e}`); }
      }
      return "";
    };
    api.on("message_sending", (event, ctx) => {
      if (ctx?.channelId !== CHANNEL) return;
      const chan = chanOf(event.to);
      // the model's reasoning written into the reply: send only the reply after it, or nothing
      const leak = stripReasoningLeak(event.content);
      if (leak.leaked) {
        log.warn?.(`${ID}: removed reasoning from a reply to ${event.to}${leak.text ? "" : " (nothing left to send)"}: "${String(event.content).slice(0, 160)}"`);
        if (!leak.text) {
          // a game's result was in that reply: the result still goes out, by itself
          leak.text = gameTextFor({ chan, to: event.to, runId: ctx?.runId });
          if (!leak.text) return { cancel: true, cancelReason: "reasoning in the reply" };
        }
      } else if (isStockRefusal(leak.text)) {
        log.warn?.(`${ID}: dropped a stock refusal to ${event.to}: "${leak.text}"`);
        leak.text = gameTextFor({ chan, to: event.to, runId: ctx?.runId });
        if (!leak.text) return { cancel: true, cancelReason: "stock refusal" };
      }
      // a reply that says NO_REPLY anywhere was meant to be silence: send nothing
      if (isSilenceLeak(leak.text)) {
        log.warn?.(`${ID}: dropped a reply that meant to stay silent: "${String(event.content).slice(0, 160)}"`);
        return { cancel: true, cancelReason: "NO_REPLY with extra text" };
      }
      // OpenClaw's compaction/context notices are for the owner, not the channel: log, don't send
      if (cfg.dropMaintenanceNotices !== false && isMaintenanceNotice(event.content) &&
          (chan || !/New session started|Agent was aborted/.test(event.content))) { // (in private it's the answer to a command)
        log.warn?.(`${ID}: kept an OpenClaw maintenance notice out of ${event.to}: "${String(event.content).slice(0, 160)}"`);
        return { cancel: true, cancelReason: "OpenClaw maintenance notice" };
      }
      // an owner just said "hush": a reply already on its way is dropped too
      if (chan && gate.dropReply(chan, Date.now())) {
        log.info?.(`${ID}: dropped a reply after an owner's hush: "${String(event.content).slice(0, 120)}"`);
        return { cancel: true, cancelReason: "hushed" };
      }
      if (chan) bursts.replied(chan);
      // Other plugins fix the text first (a game restoring a result the model reworded), then the
      // usual cleanup, duplicate check and splitting apply to the fixed text. OpenClaw gives every
      // plugin's message_sending hook the original text, so this keeps them from overriding each other.
      let text = leak.text;
      { const tm = stripToolMarkup(text);
        if (tm.stripped) {
          log.warn?.(`${ID}: removed tool-call markup from a reply to ${event.to}: "${String(text).slice(0, 160)}"`);
          if (!tm.text) return { cancel: true, cancelReason: "only tool-call markup" };
          text = tm.text;
        } }
      let fixed = false; // a game fixed the text: send it as it is, never split
      let whole = false; // a game says this line carries its text: keep it in one line
      let lines = false; // a story reply: several short lines, never "say more"
      const fixers = globalThis[OUTGOING_FIXERS];
      if (fixers instanceof Map) for (const [id, fn] of fixers) {
        try {
          // a fixer returns new text, or { text, whole } (text optional) to also keep the line whole
          const r = fn({ chan, to: event.to, text, runId: ctx?.runId });
          const rt = typeof r === "string" ? r : typeof r?.text === "string" ? r.text : null;
          if (r && typeof r === "object" && r.whole) whole = true;
          if (r && typeof r === "object" && r.lines) lines = true;
          if (rt != null && rt !== text) { text = rt; fixed = true; log.info?.(`${ID}: outgoing text fixed by ${id}`); }
        } catch (e) { log.warn?.(`${ID}: outgoing fixer ${id} failed: ${e}`); }
      }
      const now = Date.now();
      if (chan && cfg.followupNudge !== false) {
        const cut = stripNameNudge(text, nick);
        if (cut.nudge) {
          // no runId on this send: fall back to a last-follow-up turn started in the past 90 s
          const key = ctx?.runId ? (nudgeRuns.has(ctx.runId) ? ctx.runId : null)
            : [...nudgeRuns].filter(([, v]) => now - v.at < 90_000).sort((x, y) => y[1].at - x[1].at)[0]?.[0];
          const allowed = key && nudgeRuns.get(key);
          if (allowed) {
            for (const n of allowed.nicks) nudgedAt.set(low(n), now);
            nudgeRuns.delete(key);
          } else {
            text = cut.text;
            log.info?.(`${ID}: removed a "say my name" nudge that wasn't due: "${cut.nudge}"`);
          }
        }
      } else if (chan && cfg.followupNudge === false) {
        text = stripNameNudge(text, nick).text;
      }
      let clean = gate.cfg.sanitize ? sanitizeReply(text, { nick, garbledReply: gate.cfg.garbledReply, openers: gate.cfg.stockOpeners }) : text;
      if (cfg.dropDuplicates !== false && clean) {
        for (const [k, t] of recentSends) if (now - t > 30_000) recentSends.delete(k);
        // (the same words to someone else are an answer, not a repeat)
        const k = `${low(event.to)}\u0000${low(chan ? lastAsker.get(low(chan)) : "")}\u0000${String(clean).trim()}`;
        if (recentSends.has(k)) { log.info?.(`${ID}: dropped duplicate send to ${event.to}`); return { cancel: true, cancelReason: "duplicate of a reply sent seconds ago" }; }
        recentSends.set(k, now);
      }
      if (chan && String(clean ?? "").trim()) passedOn(chan, ctx?.runId);
      // someone who'd rather not say "more" gets a long answer as several short lines instead
      const askerNow = chan ? lastAsker.get(low(chan)) : "";
      if (!lines && !fixed && !whole && askerNow && replyStyle(askerNow) === "lines") lines = true;
      // long answers: first part now, the rest on "more"
      const beforeMore = clean;
      if (chan && clean && more && on(chan, "longReplies") && !lines) clean = more.outgoing(chan, clean);
      // chatty replies go out as a few short lines with typing pauses ("splitReplies" feature);
      // only when the bot can send the later lines itself, and never game output or "more" answers
      let parts = null;
      if (chan && clean && clean === beforeMore && !fixed && !whole && cfg.splitReplies?.enabled !== false && on(chan, "splitReplies") && botCanSend([{ to: event.to }])) {
        const p = splitChatty(clean, { minChars: cfg.splitReplies?.minChars ?? 140, maxParts: cfg.splitReplies?.maxParts ?? 3 });
        if (p.length > 1) parts = p;
      }
      if (lines && chan && clean && !/^(?:\/me\s|ACTION\s)/i.test(clean) && botCanSend([{ to: event.to }])) {
        const p = splitStory(clean, cfg.splitReplies?.gameLineChars ?? 350);
        if (p.length > 1) parts = p;
      }
      // game text may take two lines, broken at a sentence end (OpenClaw itself would cut mid-sentence)
      if (!parts && chan && clean && clean === beforeMore && (fixed || whole) && !/^(?:\/me\s|ACTION\s)/i.test(clean) && botCanSend([{ to: event.to }])) {
        const p = splitGameLine(clean, cfg.splitReplies?.gameLineChars ?? 350);
        if (p.length > 1) parts = p;
      }
      if (chan) {
        gate.onReply({ chan, text: clean, now });
        guard?.reply({ chan, to: lastAsker.get(low(chan)) });
        if (chanlog && clean && on(chan, "log")) chanlog.add({ chan, nick: nick || "bot", text: clean });
      }
      if (!clean) return { cancel: true, cancelReason: "empty after cleanup" };
      if (parts) {
        let wait = 0;
        for (const part of parts.slice(1)) {
          wait += typingDelayMs(part, { perChar: cfg.splitReplies?.msPerChar ?? 30 });
          const tm = setTimeout(() => {
            if (gate.dropReply(chan, Date.now())) return log.info?.(`${ID}: dropped the rest of a split reply after a hush`);
            botSend([{ to: event.to, text: part }]);
          }, wait);
          tm.unref?.();
        }
        log.info?.(`${ID}: split a reply to ${event.to} into ${parts.length} lines`);
        return { content: parts[0] };
      }
      if (clean !== event.content) return { content: clean };
      return undefined;
    });

    // ---------- tools ----------
    api.registerTool((tctx) => {
      if (!hookedClient) presence.refresh(); // tools may run in a copy that isn't following the connection
      const senderId = tctx?.requesterSenderId ?? "";
      const from = nickOf(senderId) || "someone";
      const chan = chanFor(tctx, H.defaultChannel);
      const dm = privateWith(tctx); // a private message: reminders asked for here stay private
      const owner = ownerOf(tctx, owners);
      const op = presence.isOp(chan, from);
      const say = (text) => ({ content: [{ type: "text", text }], details: {} });
      // whose lines these may show: this channel's in a channel; in private, the channels the asker is in (an owner: all)
      const scope = () => (/^[#&]/.test(String(chan)) && !dm ? chan : owner ? undefined : botChannels().filter((c) => presence.isHere(c, from)));
      const out = (r) => ({ content: [{ type: "text", text: r.message }], details: { ok: r.ok } });
      const p0 = (props, required) => ({ type: "object", additionalProperties: false, properties: props, ...(required ? { required } : {}) });
      const tools = [];
      if (chanlog) tools.push(
        { name: "irc_seen", description: "When someone was last seen: what they last said, and (if known) when they joined, left, quit, changed nick or were kicked.",
          parameters: p0({ nick: { type: "string" } }, ["nick"]),
          async execute(_id, p) {
            const n = String(p?.nick ?? "");
            if (optedOut(n)) return say(`${n} asked not to be logged.`);
            if (!hookedClient) presence.refresh();
            const where = scope();
            const s = chanlog.seen(n, where).text;
            const ev = [where ?? null].flat().map((c) => presence.lastEvent(n, c ?? undefined)).filter(Boolean).sort((a, b) => b.t - a.t)[0];
            const extra = ev ? ` Last channel event: ${ev.kind === "nick" ? `changed nick to ${ev.detail}` : ev.kind}${ev.kind !== "nick" && ev.detail ? ` (${ev.detail})` : ""} ${Math.round((Date.now() - ev.t) / 60_000)} minutes ago in ${ev.chan}.` : "";
            const here = chan && presence.isHere(chan, n) ? ` ${n} is in ${chan} right now.` : "";
            const aka = presence.alsoKnownAs(n);
            return say(s + extra + here + (aka.length ? ` Also seen as ${aka.join(", ")}.` : ""));
          } },
        { name: "irc_search", description: "Search the channel log (nicks and times): 'what did X say about Y', 'how many times has X said Y'. The first line gives the true total of matching lines (and how many times a single word appears) and how far back the log goes; only the newest lines are shown (limit, up to 30), so count from that first line, not from the lines listed. Words match inside longer words (peesh finds peeshcat).",
          parameters: p0({ nick: { type: "string" }, query: { type: "string" }, days: { type: "number" }, limit: { type: "number" } }),
          async execute(_id, p) { return say(chanlog.search({ nick: p?.nick, query: p?.query, days: p?.days, limit: p?.limit, chan: scope() }).text); } },
        { name: "irc_about", description: "What someone has talked about in the channel: a spread of their real lines over the whole log (not just the newest) and what others said to them. Use it before describing anyone: 'tell me about X', 'who is X', 'who am I', 'what's X into'. Only for people (IRC nicks): if X is software, a project or a topic (I38, Fenrir, irssi...), use docs_lookup or web_search instead.",
          parameters: p0({ nick: { type: "string" } }, ["nick"]),
          async execute(_id, p) {
            if (optedOut(p?.nick)) return say(`${p?.nick} asked not to be logged.`);
            return say(chanlog.about({ nick: p?.nick, chan: scope() }).text);
          } },
        { name: "irc_catchup", description: "What did I miss? Channel lines since the asker was last around (or the last N hours), with how to tell them.",
          parameters: p0({ hours: { type: "number" } }),
          async execute(_id, p) { return say(chanlog.catchup({ nick: from, hours: p?.hours, chan, style: cfg.catchupStyle ?? "tabloid" }).text); } },
        { name: "irc_tell", description: "Leave a message for someone; you'll be prompted to deliver it when they next speak in the channel, where everyone sees it (tell whoever asks in private).",
          parameters: p0({ to: { type: "string" }, message: { type: "string" } }, ["to", "message"]),
          async execute(_id, p) { return optedOut(p?.to) ? say(`${p?.to} opted out of being remembered, so I can't hold messages for them.`) : out(chanlog.addTell({ from, to: String(p?.to ?? ""), message: p?.message, dm: Boolean(dm) })); } },
        { name: "irc_quote_add", description: "Add a line someone really said to the quote book (their nick and a few words).",
          parameters: p0({ nick: { type: "string" }, words: { type: "string" } }, ["nick", "words"]),
          async execute(_id, p) { return out(chanlog.addQuote({ nick: String(p?.nick ?? ""), words: p?.words, addedBy: from, chan: scope() })); } },
        { name: "irc_quote", description: "A quote: random, by nick, by words, or by number.",
          parameters: p0({ nick: { type: "string" }, query: { type: "string" }, id: { type: "number" } }),
          async execute(_id, p) { return out(chanlog.quote({ nick: p?.nick, query: p?.query, id: p?.id, chan: scope() })); } },
        { name: "irc_karma", description: "Karma (nick++ / nick--): a nick, or the top 5.",
          parameters: p0({ nick: { type: "string" } }),
          async execute(_id, p) { return say(chanlog.karmaOf(p?.nick)); } },
        { name: "channel_stats", description: "Channel statistics: top talkers, busiest hour, top words, or one person's stats.",
          parameters: p0({ days: { type: "number" }, nick: { type: "string" } }),
          async execute(_id, p) { return say(chanlog.stats({ chan, days: p?.days, nick: p?.nick, botNick: nick, hourZone: tz }).text); } },
      );
      // Owner-only tools are offered to everyone and refuse others themselves: a tool list that changes
      // with the speaker makes OpenClaw re-send the whole tool list into the conversation each time.
      if (chanlog) tools.push({ name: "irc_quote_delete", description: "Delete a quote by number (owners only).",
        parameters: p0({ id: { type: "number" } }, ["id"]),
        async execute(_id, p) { return owner ? out(chanlog.deleteQuote(p?.id)) : say("Only my owners can delete quotes."); } });
      if (reminders) tools.push(
        { name: "remind", description: `Set a reminder; ${sendAsBot ? "you deliver it yourself when it is due" : `${helperNick}, your helper, delivers it`}. 'when' like "20m", "at 6pm", "tomorrow at 9am" in 'timezone' (default: the asker's saved time zone, else ${tz}). 'via': channel, private ('pm me', 'msg me', 'query me') or notice ('notice me'); private and notice only to the asker. Asked for in a private message, it comes privately unless they ask for the channel. 'repeat': daily, weekdays, weekly. Write 'line' as the reminder in your own voice.`,
          parameters: p0({ when: { type: "string" }, what: { type: "string" }, to: { type: "string" }, via: { type: "string", enum: ["channel", "private", "notice"] },
            timezone: { type: "string" }, repeat: { type: "string", enum: ["daily", "weekdays", "weekly"] }, line: { type: "string" } }, ["when", "what"]),
          async execute(_id, p) { return out(await reminders.create({ from, to: p?.to, what: p?.what, when: p?.when, via: p?.via || (dm ? "private" : undefined), isAdmin: owner, timeZone: p?.timezone || zoneOf(from) || undefined, line: p?.line, repeat: p?.repeat, chan: !dm && /^[#&]/.test(chan) ? chan : undefined, private: Boolean(dm) })); } },
        { name: "long_replies", description: "How the asker likes long answers: more (the first part, then they say \"more\" for the rest) or lines (all of it at once as several short lines). Set it when they ask; with no style, says theirs.",
          parameters: p0({ style: { type: "string", enum: ["more", "lines"] } }),
          async execute(_id, p) {
            if (!p?.style) return say(`${from} gets long answers ${replyStyle(from) === "lines" ? "as several short lines" : "in parts: say more for the next one"}.`);
            setReplyStyle(from, p.style);
            return say(p.style === "lines" ? `Done: ${from} gets long answers as several short lines from now on, no "say more".` : `Done: ${from} gets long answers in parts again; say "more" for the next one.`);
          } },
        { name: "reminders", description: "List pending reminders (owners: all), or cancel one by number.",
          parameters: p0({ cancel: { type: "string" }, all: { type: "boolean" } }),
          async execute(_id, p) { return p?.cancel ? out(await reminders.cancel({ nick: from, id: p.cancel, isAdmin: owner, inChannel: !dm })) : out(reminders.list({ nick: from, all: p?.all === true && owner, inChannel: !dm })); } },
        { name: "birthday_set", description: "Save a birthday (own; owners any). The helper greets them at 9am their time.",
          parameters: p0({ date: { type: "string" }, nick: { type: "string" }, timezone: { type: "string" } }, ["date"]),
          async execute(_id, p) { return out(birthdays.set({ nick: p?.nick, date: p?.date, by: from, isAdmin: owner, timeZone: p?.timezone || zoneOf(p?.nick) || undefined, chan: /^[#&]/.test(chan) ? chan : undefined })); } },
        { name: "birthdays", description: "Upcoming birthdays, one person's (nick), or remove one (forget true).",
          parameters: p0({ days: { type: "number" }, nick: { type: "string" }, forget: { type: "boolean" } }),
          async execute(_id, p) { return p?.forget ? out(birthdays.forget({ nick: p?.nick, by: from, isAdmin: owner })) : out(p?.nick ? birthdays.get(p.nick) : birthdays.upcoming({ days: p?.days ?? 30 })); } },
      );
      tools.push({ name: "irc_who", description: "Who's in this channel right now (ops, voiced, others) and the topic.",
        parameters: p0({}), async execute() { if (!hookedClient) presence.refresh(); const t = presence.topicOf(chan); return say(presence.describeHere(chan) + (t ? ` Topic: ${t}` : "")); } });
      tools.push({ name: "irc_joins", description: "Comings and goings in this channel: who joined, left, quit (with their quit message), was kicked or changed nick, newest last, and who's here now. " +
          "Give a nick for just theirs ('when did dave leave?', 'is sam still here?'). hours: how far back (default 6, up to 168). Only what happened since the bot started watching is known.",
        parameters: p0({ nick: { type: "string" }, hours: { type: "number" } }),
        async execute(_id, p) {
          const who = String(p?.nick ?? "").trim().replace(/^@/, "");
          if (who && optedOut(who)) return say(`${who} asked not to be logged.`);
          if (!hookedClient) presence.refresh();
          const hours = Math.min(168, Math.max(1, Number(p?.hours) || (who ? 168 : 6)));
          const evs = presence.history(chan, { sinceMs: hours * 3_600_000, nick: who || undefined }).filter((e) => !optedOut(e.nick) && !(e.kind === "nick" && optedOut(e.detail))).slice(-40);
          const when = (t) => new Date(t).toLocaleString("en-US", { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit" });
          const verb = (e) => e.kind === "joined" ? "joined" : e.kind === "left" ? `left${e.detail ? ` (${e.detail})` : ""}` : e.kind === "quit" ? `quit${e.detail ? ` (${e.detail})` : ""}`
            : e.kind === "kicked" ? `was kicked ${e.detail}` : `changed nick to ${e.detail}`;
          const lines = evs.map((e) => `${when(e.t)}: ${e.nick} ${verb(e)}`);
          const here = who ? (presence.isHere(chan, who) ? `${who} is in ${chan} right now.` : `${who} isn't in ${chan} right now.`) : presence.describeHere(chan);
          return say(`${lines.length ? `In the last ${hours} hours${who ? ` for ${who}` : ""}:\n${lines.join("\n")}` : `Nothing${who ? ` for ${who}` : ""} in the last ${hours} hours that I saw.`}\n${here}`);
        } });
      tools.push({ name: "irc_greet", description: "Use this (not memory notes) whenever someone asks to be greeted, or not, when they join or come back ('greet me when I come back', 'say hi when I log on', 'greet me like a pirate', 'stop greeting me'): only this tool makes it happen. " +
          "You say hello in your own voice when someone who asked for it comes back after a few hours. Nobody is greeted until they ask. " +
          "action on / off: start or stop greeting the asker (owners and ops can do it for anyone with nick). note: how someone likes to be greeted (up to 150 characters; it also turns theirs on; empty clears it), " +
          "for the asker or, for owners and ops, anyone. channel_off / channel_on: switch greetings off or back on for this whole channel (owners and ops; on unless switched off). status: the channel's switch and someone's setting.",
        parameters: p0({ action: { type: "string", enum: ["channel_on", "channel_off", "off", "on", "note", "status"] }, nick: { type: "string" }, note: { type: "string" } }, ["action"]),
        async execute(_id, p) {
          const chanOn = greeter.channelOn(chan) ?? on(chan, "greet");
          if (p?.action === "channel_on" || p?.action === "channel_off") {
            if (!owner && !op) return say(`Only an owner or op can switch greetings ${p.action === "channel_on" ? "on" : "off"} in ${chan}.`);
            greeter.setChannel(chan, p.action === "channel_on");
            return say(p.action === "channel_on" ? `Done: greetings are on in ${chan} for people who asked for them.` : `Done: greetings are off in ${chan}, even for people who asked.`);
          }
          const who = String(p?.nick ?? "").trim().replace(/^@/, "") || from;
          const self = low(who) === low(from);
          if (p?.action === "status") { const g = greeter.pref(who); return say(`Greetings are ${chanOn ? "on" : "off"} in ${chan}. ${g?.on ? `${who} asked to be greeted${g.note ? `, like this: ${g.note}` : ""}.` : `${who} hasn't asked to be greeted (they can turn it on).`}`); }
          if (!self && !owner && !op) return say(`Only ${who} (or an owner or op) can change ${who}'s greeting.`);
          if (p?.action === "off") { greeter.setOn(who, false, from); return say(`Done: no more greetings for ${who} when they join.`); }
          if (p?.action === "on") { greeter.setOn(who, true, from); return say(`Done: ${who} gets a hello when they come back after a few hours away.`); }
          greeter.setNote(who, p?.note, from);
          return say(p?.note ? `Saved: ${who} gets greeted like this: ${String(p.note).slice(0, 150)}.` : `Cleared how ${who} likes to be greeted.`);
        } });
      if (chanlog) tools.push({ name: "irc_links", description: "Links people shared in the channel, with titles when known: 'what was that link dave posted', 'the youtube link about cats'. Filter by nick and days; search describes the link in plain words and is matched by meaning (best matches first), so 'braille display review' finds a page titled 'Focus 40 Blue hands-on'. Without search: newest first.",
        parameters: p0({ nick: { type: "string" }, search: { type: "string" }, days: { type: "number" }, all_channels: { type: "boolean", description: "Owners only" } }),
        async execute(_id, p) {
          if (p?.nick && optedOut(p.nick)) return say(`${p.nick} asked not to be logged.`);
          const lookupTitle = globalThis[Symbol.for("openclaw.chat-links.lookupTitle")];
          const r = await chanlog.linksByMeaning({ ranker: linkvec, lookupTitle, nick: p?.nick, query: p?.search, days: p?.days, chan: p?.all_channels && owner ? undefined : scope(),
            skipNicks: [nick, helperNick].filter(Boolean) });
          return say(r.text);
        } });
      if (zones) tools.push({ name: "person_time", description: "Per-person time zones. To save: when someone tells you where they are or their time zone, pass set_time_zone as an IANA name (America/New_York, Europe/Berlin, Asia/Kolkata); people set their own, owners anyone's. To ask: 'what time is it for dave' - pass nick alone. Their reminders and birthdays then use their own time.",
        parameters: p0({ nick: { type: "string", description: "Whose time; default the person asking" }, set_time_zone: { type: "string" } }),
        async execute(_id, p) {
          const who = String(p?.nick || from);
          if (p?.set_time_zone) {
            if (optedOut(who)) return say(`${who} asked not to be remembered.`);
            return out(zones.set({ nick: who, zone: p.set_time_zone, by: from, isAdmin: owner }));
          }
          return out(globalThis[ZONES_API].describe(who, from));
        } });
      tools.push({ name: "irc_quiet", description: "Quiet the bot in this channel (owners or channel operators): minutes (default 30), mode silent (only owners and ops get through) or owners (only owners). Pass off true to lift it, or nothing to see the state.",
        parameters: p0({ minutes: { type: "number" }, mode: { type: "string", enum: ["silent", "owners"] }, off: { type: "boolean" } }),
        async execute(_id, p) {
          if (!p?.off && p?.minutes === undefined && p?.mode === undefined) { const q = quiet.current(chan); return say(q ? `${chan} is in ${q.mode} mode (${q.reason}).` : `${chan} isn't quiet.`); }
          if (!owner && !op) return say("Only owners and channel operators can quiet me.");
          if (!owner && quiet.current(chan)?.mode === "owners") return say("An owner set owners-only mode, so only an owner can change it.");
          if (p?.mode === "owners" && !owner) return say("Only owners can switch to owners-only mode.");
          return out(p?.off ? quiet.clear(chan) : quiet.set({ chan, minutes: p?.minutes, mode: p?.mode, by: from }));
        } });
      if (privacy) tools.push({ name: "irc_privacy", description: "Privacy for the person asking: policy (what's kept), opt_out (stop logging and remembering them, and clear what's kept), opt_in, forget_me (clear what's kept). Owners can pass nick to forget someone else.",
        parameters: p0({ action: { type: "string", enum: ["policy", "opt_out", "opt_in", "forget_me"] }, nick: { type: "string" } }, ["action"]),
        async execute(_id, p) {
          const target = owner && p?.nick ? String(p.nick) : from;
          if (p?.action === "policy") return say(POLICY(cfg.log?.days ?? 30, peers ? (feed ? "This bot also uses Honcho memory, which learns facts about people from what they say in the channel, including lines not aimed at the bot; forgetting someone deletes those facts too. " : "This bot also uses Honcho memory, which learns facts from the conversation; forgetting someone deletes those facts too. ") : ""));
          if (p?.action === "opt_in") { privacy.optIn(target); return say(`${target} is back to normal logging.`); }
          if (!mayForget(target, senderId)) return say(`${target} is an owner's nick; only they can do that, from their own connection.`);
          if (p?.action === "opt_out") privacy.optOut(target);
          const done = await forgetAll(target);
          return say(`${p?.action === "opt_out" ? `${target} won't be logged or remembered from now on. ` : ""}Cleared for ${target}: ${done.join("; ") || "nothing was kept"}.`);
        } });
      if (guard) tools.push({ name: "irc_guard", description:
          "Owners only: who are you ignoring? The permanent ignore list (config) and nicks the loop guard "
          + "blocked for a while. Pass unblock with a nick to unblock someone the loop guard blocked. Call this instead of guessing.",
        parameters: p0({ unblock: { type: "string" } }),
        async execute(_id, p) {
          if (!owner) return say("Only my owners can see or change who I'm ignoring.");
          const fixed = gate.ignoreList();
          if (p?.unblock) {
            if (guard.unblock(p.unblock)) return say(`Unblocked ${p.unblock}.`);
            if (fixed.some((n) => low(n) === low(p.unblock))) return say(`${p.unblock} is on the permanent ignore list in the config; only whoever runs me can change that there.`);
            return say(`${p.unblock} wasn't blocked.`);
          }
          const b = guard.blockedList();
          return say(`Loop guard: ${b.length ? b.map((x) => `${x.nick} (${x.minutes} min left)`).join(", ") : "nobody blocked right now"}. `
            + `Always ignored (config): ${fixed.join(", ") || "nobody"}.`);
        } });
      return tools;
    }, { names: ["irc_seen", "irc_search", "irc_about", "irc_catchup", "irc_tell", "irc_quote_add", "irc_quote", "irc_karma", "channel_stats", "irc_quote_delete",
      "remind", "reminders", "long_replies", "birthday_set", "birthdays", "irc_who", "irc_joins", "irc_greet", "irc_quiet", "irc_privacy", "irc_guard", "irc_links", "person_time"] });

    log.info?.(`${ID}: ready (nick ${nick || "unset"}, helper ${helperMode}${helperMode !== "off" ? ` as ${helperNick}` : ""}, ignoring ${gate.ignoreList().join(", ") || "nobody"})`);
  },
});
