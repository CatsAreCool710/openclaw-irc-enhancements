import { stripToolMarkup, isMaintenanceNotice, isSilenceLeak, isStockRefusal, stripReasoningLeak } from "../lib/notices.js";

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
console.log("reasoning written into the reply");
{
  const leaks = ["This is a follow-up from sam after our exchange. They're saying \"le sigh. still no snowballz\" — that's about the weather and the lack of snow, likely continuing our conversation about Ohio getting fog instead of snow tomorrow.\n\nThis is addressed TO me (continuing our chat), not about me. I should reply with a brief, playful response matching their vibe.\n\nThey mentioned wanting snowballz but apparently Ohio's not cooperating. I'll keep it short and match their energy.\n\nWell, Ohio's clearly never heard of your standards. It's plotting fog instead of actual precipitation that would make a snowball worth a damn. Bet it'll apologize when that 20°F low hits tomorrow.", "NO_REPLY\n\nWait — sam is talking TO me here, continuing our conversation about the weather and Ohio. They're reacting to my last message about fog instead of snow. The \"le sigh\" comment and now \"ya better fix that internal monologue lol\" suggests they're commenting on something I said or the lack of snowball weather.\n\nThis is a follow-up to me. I should reply with a brief, playful response matching their energy and keeping it short per SOUL.md guidelines.I thought my internal monologue was working fine! Maybe Ohio needs to hear directly from the sky that it's time to dump some actual precipitation instead of just teasing us with fog."];
  const a = stripReasoningLeak(leaks[0]);
  ok(a.leaked && a.text.startsWith("Well, Ohio's clearly never heard") && !/I should|their energy/.test(a.text), `kept only the reply: ${a.text.slice(0, 70)}`);
  const b = stripReasoningLeak(leaks[1].replace(/^NO_REPLY\s*/, ""));
  ok(b.leaked && b.text.startsWith("I thought my internal monologue was working fine!") && !/SOUL/.test(b.text), `kept only the reply: ${b.text.slice(0, 70)}`);
  for (const t of ["I need to provide a response to the user's message. Let me analyze what happened: Sam typed `petname Riff to Gus` and the game command executed. I need to: Tell it in my own words",
    "Okay, let me think through what happened here.", "We need to respond to the user in one line.", "The user typed `fish`. I should tell the result."])
    ok(stripReasoningLeak(t).leaked && stripReasoningLeak(t).text === "", `a plan, all of it: ${t.slice(0, 40)}`);
  for (const t of ["I need to give my message bottle back to the sea.", "Let me think about it, sam. No.", "I need to reply to my fan mail, so make it quick.", "The user's message box in that app is at the bottom, and Enter sends it.", "I'm sorry, but I can't respond to that with a straight face, sam."])
    ok(!stripReasoningLeak(t).leaked && !isStockRefusal(t), `kept: ${t}`);
  ok(isStockRefusal("I'm sorry, but I cannot provide a response to this message.") && isStockRefusal("I am unable to respond to this request."), "a stock refusal");
  const c = stripReasoningLeak("This is a follow-up from sam. I should reply with a brief joke, matching their vibe.");
  ok(c.leaked && c.text === "", "all thinking, no reply: nothing to send");
  for (const t of ["I should check the docs on that, boss.", "They're saying snow by Friday, so I should reply to the landlord.",
    "Match their energy? Sam never matches anyone's energy.", "The user manual says hold the power button."])
    ok(!stripReasoningLeak(t).leaked, `keeps: ${t}`);
}
// tool-call markup a model leaks into its reply
ok(stripToolMarkup("Keep dreaming, sam.</arg_value>").text === "Keep dreaming, sam.", "stray closing tag removed");
ok(stripToolMarkup("Sure. <tool_call>message<arg_key>to</arg_key><arg_value>#c</arg_value></tool_call>").text === "Sure.", "whole tool call removed");
ok(stripToolMarkup("<tool_call>x</tool_call>").text === "", "nothing left");
for (const t of ["I use <b>bold</b> sometimes", "a < b > c", "the parameter is fine"]) ok(!stripToolMarkup(t).stripped, `keeps: ${t}`);
console.log(fails ? `${fails} FAILED` : "all notice tests passed");
process.exit(fails ? 1 : 0);
