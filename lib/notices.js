// OpenClaw's own notices: context maintenance ("Compaction completed with a degraded summary...",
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
      // a failed turn, and the refusal of a "!command" someone typed (OpenClaw's shell commands)
      String.raw`OpenClaw couldn't finish this reply\b`,
      // said to whoever typed /new or /stop: noise for everyone else in a channel
      String.raw`(?:✅\s*)?New session started\.?\s*$`,
      String.raw`(?:⚙️\s*)?Agent was aborted\.?\s*$`,
      String.raw`(?:bash|Shell commands?) (?:is|are) disabled\b`,
    ].join("|") +
    ")",
  "iu",
);

export const isMaintenanceNotice = (text) => NOTICE_RE.test(String(text ?? ""));

// The model meant to stay silent but explained why first ("Dane, that lol wasn't for me, so NO_REPLY.").
// OpenClaw only stays quiet when the whole reply is the token, so anything containing it would be posted.
const SILENCE_RE = /(?<![\w-])NO_REPLY(?![\w-])/;
export const isSilenceLeak = (text) => SILENCE_RE.test(String(text ?? ""));

// Some model hosts now and then write the model's reasoning into the reply itself, with nothing
// marking it ("This is a follow-up from sam... I should reply with a brief, playful response
// matching their vibe. Well, ..."). Two or more of these tells means that's what happened.
const META = new RegExp(String.raw`(?:SOUL\.md|AGENTS\.md|USER\.md|\baddressed (?:TO|to) me\b|\btalking (?:TO|to) me\b|\bnot about me\b|` +
  String.raw`\b(?:is|was) a follow-up (?:from|to)\b|\bI should (?:reply|respond|answer|stay (?:quiet|silent)|keep)\b|` +
  String.raw`\b(?:reply|respond) with a (?:brief|short|quick|playful)\b|\bmatch(?:ing)? their (?:vibe|energy|tone)\b|` +
  String.raw`\bkeep(?:ing)? it (?:short|brief) (?:and|per)\b|\b[Tt]he user(?:'s)? (?:is|was|wants|asked|says)\b|\bper (?:my|the) (?:guidelines|instructions|persona)\b)`, "g");
// sentences that are thinking about the reply rather than the reply
const META_SENTENCE = new RegExp(META.source + String.raw`|^(?:This is|They(?:'re| are| mentioned| said)|The "|I'll (?:keep|reply|respond|match)|Wait\b|So I\b|Let me\b)`);
// a reply that opens by planning itself ("I need to provide a response to the user's message. Let me
// analyze what happened: ...") is a plan all the way through: none of it is meant for anyone
const PLAN = new RegExp(String.raw`^\s*(?:(?:ok(?:ay)?|alright|hmm|so)\b[,.]?\s+)?(?:` +
  String.raw`(?:I|we) (?:need|have) to (?:provide|give|write|craft|produce|generate|send|respond|reply)\b[^.!?\n]{0,50}\b(?:response|reply|(?:the|this) (?:user|message|request))\b|` +
  String.raw`let me (?:analy[sz]e|think (?:through|about)|craft|draft)\b[^.!?\n]{0,50}\b(?:what happened|the user|(?:the|this|my) (?:message|response|reply|request))\b|` +
  String.raw`the user(?:'s message| (?:typed|sent|just said|is (?:asking|saying))\b)[^.!?\n]{0,200}[.!?:]\s+(?:I|we) (?:need|should|have)\b)`, "i");
// a stock refusal of an ordinary line, as the whole reply
const REFUSAL = /^\s*I['\u2019]?(?:m| am) (?:sorry|unable)\b[^.!?\n]{0,20}\b(?:cannot|can['\u2019]?t|unable|to) (?:to )?(?:provide a (?:response|reply)|respond|reply)(?: to (?:this|that|your) (?:message|request))?[.!]?\s*$/i;
export const isStockRefusal = (text) => REFUSAL.test(String(text ?? ""));

export function stripReasoningLeak(text) {
  const t = String(text ?? "");
  if (PLAN.test(t)) return { leaked: true, text: "" };
  const hits = t.match(META) ?? [];
  // "the user is" on its own is how anyone explains software; there has to be a sign it's about replying
  if (hits.length < 2 || !hits.some((h) => !/^the user|\.md$/i.test(h))) return { leaked: false, text: t };
  const body = t.replace(/^\s*NO_REPLY\s*/, "");
  // sentences, also where a period runs straight into the next one ("guidelines.I thought")
  const parts = body.split(/\n\s*\n|(?<=[.!?])\s*(?=[A-Z"'\u2018\u201c])/).map((x) => x.trim()).filter(Boolean);
  let last = -1;
  parts.forEach((x, i) => { if (META_SENTENCE.test(x)) last = i; });
  const rest = parts.slice(last + 1).join(" ").trim();
  return { leaked: true, text: rest.length >= 20 ? rest : "" };
}

// tool-call markup some models leak into a reply ("</arg_value>", "<tool_call>", DeepSeek's "<｜DSML｜…>")
const TOOL_TAG = /<\/?\s*(?:arg_key|arg_value|tool_call|tool_calls|tool_response|function_calls?|invoke|parameter|antml:[a-z_]+)\b[^>]*>|<\/?[|\uff5c]DSML[|\uff5c][^>]*>/gi;
const TOOL_BLOCK = /<tool_calls?\b[^>]*>[\s\S]*?<\/tool_calls?>|<function_calls>[\s\S]*?<\/function_calls>/gi;
export function stripToolMarkup(text) {
  const t = String(text ?? "");
  const out = t.replace(TOOL_BLOCK, "").replace(TOOL_TAG, "").replace(/[ \t]{2,}/g, " ").trim();
  return { stripped: out !== t.trim(), text: out };
}
