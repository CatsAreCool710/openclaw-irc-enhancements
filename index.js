// openclaw-irc-followup: a conversation gate for OpenClaw IRC bots.
// The bot answers when its nick starts or ends a line, keeps listening to the same person for a
// few follow-up lines, ignores listed nicks, sees the channel lines it missed as background,
// and has its replies cleaned up for IRC and screen readers. IRC only; other channels are untouched.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { IrcFollowupGate, sanitizeReply } from "./gate.js";

const PLUGIN_ID = "irc-followup";
const CHANNEL = "irc";
const nickOf = (senderId) => String(senderId ?? "").split("!")[0];
const chanOf = (v) => {
  const m = String(v ?? "").match(/[#&][^\s,:]+/);
  return m ? m[0] : "";
};

function botNickFromHost(api) {
  try {
    const cfg = api.runtime?.config?.current?.() ?? api.config;
    return cfg?.channels?.irc?.nick || "";
  } catch {
    return "";
  }
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "IRC Follow-up",
  description: "IRC conversation gate: nick at start/end of a line, follow-up windows, ignore list, missed-line context, reply cleanup.",
  register(api) {
    const log = api.logger ?? console;
    const conf = { ...(api.pluginConfig ?? {}) };
    if (!conf.nick) conf.nick = botNickFromHost(api);
    const gate = new IrcFollowupGate(conf);
    const nick = gate.cfg.nick;
    const pending = new Map(); // sessionKey -> [{ nick, followup, chan }]
    const runs = new Map(); // runId -> { followupNicks }

    if (!nick) log.warn?.(`${PLUGIN_ID}: no bot nick configured (set config.nick or channels.irc.nick); passing every line through`);

    api.on("before_dispatch", (event, ctx) => {
      const channel = event.channel ?? ctx?.channelId;
      if (channel !== CHANNEL || !event.isGroup) return;
      const senderId = event.senderId ?? ctx?.senderId ?? "";
      const who = nickOf(senderId);
      const chan = chanOf(ctx?.conversationId) || chanOf(event.sessionKey) || chanOf(ctx?.sessionKey) || "#?";
      const text = event.content ?? event.body ?? "";
      const d = gate.inbound({ nick: who, senderId, chan, text, now: Date.now() });
      if (!d.pass) {
        if (d.logged) log.info?.(`${PLUGIN_ID}: skip ${who}: ${d.reason}: ${JSON.stringify(text.slice(0, 160))}`);
        return { handled: true };
      }
      log.info?.(`${PLUGIN_ID}: dispatch ${who} ${d.direct ? "direct" : d.reason}: ${JSON.stringify(text.slice(0, 200))}`);
      const key = event.sessionKey ?? ctx?.sessionKey ?? chan;
      if (!pending.has(key)) pending.set(key, []);
      pending.get(key).push({ nick: who, followup: Boolean(d.followup), chan });
      return undefined;
    });

    api.on("before_prompt_build", (event, ctx) => {
      if ((ctx?.channel ?? ctx?.messageProvider) !== CHANNEL) return;
      const key = ctx?.sessionKey;
      const items = (key && pending.get(key)) || [];
      if (key) pending.delete(key);
      const chan = items[0]?.chan || chanOf(key);
      const missed = chan ? gate.takeMissed(chan) : [];
      const parts = [];
      if (missed.length) {
        parts.push(
          "Recent channel lines you were not tagged in (background only, don't answer them directly):\n" +
            missed.map((m) => `<${m.nick}> ${m.text}`).join("\n"),
        );
      }
      const fu = items.filter((i) => i.followup);
      if (fu.length) {
        const names = [...new Set(fu.map((i) => i.nick))];
        parts.push(
          `[follow-up] ${names.join(" and ")} didn't use your name this time; they were just talking with you. ` +
            "Decide: is this line talking TO you, or ABOUT you / to someone else? If it isn't for you, reply with exactly NO_REPLY.",
        );
        if (ctx?.runId) runs.set(ctx.runId, { followupNicks: names });
      }
      if (!parts.length) return;
      return { appendContext: parts.join("\n\n") };
    });

    api.on("llm_output", (event) => {
      const info = runs.get(event.runId);
      if (!info) return;
      runs.delete(event.runId);
      const last = String(event.assistantTexts?.[event.assistantTexts.length - 1] ?? "").trim();
      if (/^NO_REPLY\W*$/.test(last)) {
        for (const n of info.followupNicks) gate.onSilence(n);
        log.info?.(`${PLUGIN_ID}: follow-up slot returned for ${info.followupNicks.join(", ")} (NO_REPLY)`);
      }
    });

    api.on("message_sending", (event, ctx) => {
      if (ctx?.channelId !== CHANNEL) return;
      const clean = gate.cfg.sanitize ? sanitizeReply(event.content, { nick, garbledReply: gate.cfg.garbledReply }) : event.content;
      const chan = chanOf(event.to);
      if (chan) gate.onReply({ chan, text: clean, now: Date.now() });
      if (!clean) return { cancel: true, cancelReason: "empty after cleanup" };
      if (clean !== event.content) return { content: clean };
      return undefined;
    });

    log.info?.(
      `${PLUGIN_ID}: ready (nick ${nick || "unset"}, follow-up ${gate.cfg.followupSeconds}s x${gate.cfg.followupMax}, ` +
        `ignoring ${[...gate.ignored].join(", ") || "nobody"})`,
    );
  },
});
