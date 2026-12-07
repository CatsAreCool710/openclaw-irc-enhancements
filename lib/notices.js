// OpenClaw's own context-maintenance notices ("Compaction completed with a degraded summary...",
// "Continuing with bounded recent context...", "Memory maintenance temporarily failed..."). OpenClaw
// posts some of them to the chat whatever compaction.notifyUser says. They're meant for the bot's
// owner, not a public channel, so the plugin logs them instead of sending them.
const NOTICE_RE = new RegExp(
  String.raw`^\s*(?:⚠️|⚠|🧹)?\s*(?:` +
    [
      String.raw`Compacting context\.\.\.`,
      String.raw`(?:Server-side )?Compaction (?:complete|completed with a degraded summary|incomplete|not needed)\b`,
      String.raw`Context trimmed because the summarizer refused\b`,
      String.raw`Continuing with bounded recent context\b`,
      String.raw`Memory maintenance temporarily failed\b`,
    ].join("|") +
    ")",
  "iu",
);

export const isMaintenanceNotice = (text) => NOTICE_RE.test(String(text ?? ""));

// The model meant to stay silent but explained why first ("Dane, that lol wasn't for me, so NO_REPLY.").
// OpenClaw only stays quiet when the whole reply is the token, so anything containing it would be posted.
const SILENCE_RE = /(?<![\w-])NO_REPLY(?![\w-])/;
export const isSilenceLeak = (text) => SILENCE_RE.test(String(text ?? ""));
