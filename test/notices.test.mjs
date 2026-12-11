import { isMaintenanceNotice, isSilenceLeak } from "../lib/notices.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
console.log("OpenClaw maintenance notices stay out of the channel");
const drop = [
  "⚠️ Compaction completed with a degraded summary. Older details, exact identifiers, or pending requests may be missing. Resend important context; /new or a larger model can help.",
  "⚠️ Compaction completed with a degraded summary. Older details may be missing.\n\n⚠️ Continuing with bounded recent context. Older history outside that window is omitted for this turn.",
  "⚠️ Context trimmed because the summarizer refused. Recent turns were kept verbatim.",
  "⚠️ Continuing with bounded recent context. Older history outside that window is omitted for this turn; resend any earlier details needed for your request. Full history remains saved.",
  "⚠️ Memory maintenance temporarily failed; continuing your reply.",
  "🧹 Compacting context...", "🧹 Compaction complete", "🧹 Compaction incomplete", "🧹 Compaction not needed",
  "🧹 Server-side compaction complete (120k → 40k)",
  "OpenClaw couldn't finish this reply. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.",
  "bash is disabled. Set commands.bash=true to enable. Docs: https://docs.openclaw.ai/tools/slash-commands#configuration",
];
const keep = [
  "Compaction is what squishes old chat into a summary, Jerry.",
  "My memory maintenance? Coffee and spite.",
  "⚠️ Heads up: the server reboots at 6.",
  "⚠️ Confirm /new This starts a fresh session and discards the current conversation history.",
  "Continuing with the story: the cat won.",
  "the compaction complete message is spam lol",
  "Yeah, bash is great for that, Kyle.",
  "I couldn't finish this reply without coffee.",
];
for (const t of drop) ok(isMaintenanceNotice(t), `drops: ${t.slice(0, 60)}`);
for (const t of keep) ok(!isMaintenanceNotice(t), `keeps: ${t.slice(0, 60)}`);
console.log("replies that meant to stay silent");
for (const t of ['NO_REPLY', 'Dane, that "lol" was aimed at my grow-tip refusal, so NO_REPLY.', "Not for me. NO_REPLY", "NO_REPLY (talking to Kyle)"]) ok(isSilenceLeak(t), `drops: ${t}`);
for (const t of ["No reply from the tent yet.", "I replied no.", "NO_REPLY_TOKEN is a variable name", "Use MY_NO_REPLY here"]) ok(!isSilenceLeak(t), `keeps: ${t}`);
console.log(fails ? `${fails} FAILED` : "all notice tests passed");
process.exit(fails ? 1 : 0);
