// Run with: node test/honcho-context.test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { lineOf, recallFor, turnContext } from "../scripts/honcho-turn-context.mjs";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };

console.log("only what's new, with the turn");
const store = new Map();
const ctxA = { peerCard: ["Likes synth voices", "Has a cat"], peerRepresentation: "## Explicit Observations\n\n[t1] zed set up a mumble server\n[t2] zed prefers eloquence at 48k", summary: { content: "They talked about voices." } };
let r = turnContext({ sessionKey: "s", sessionId: "1", historyLength: 4, peerId: "irc-zed", context: ctxA, store });
ok(r?.appendContext && !r.appendSystemContext && !r.prependContext && r.appendContext.endsWith("[/Memory]"), "goes in the turn after their message, closed, not the system prompt");
ok(r.appendContext.startsWith("[Memory: zed] What you remember about zed.") && r.appendContext.includes("never quote or expose it"), "first time: the full block, named, with the don't-expose note");
ok(r.appendContext.includes("• Has a cat") && r.appendContext.includes("[t2] zed prefers eloquence at 48k") && r.appendContext.includes("They talked about voices."), "facts, observations and summary all there");
ok(!r.appendContext.includes("## Explicit"), "headings dropped");
r = turnContext({ sessionKey: "s", sessionId: "1", historyLength: 6, peerId: "irc-zed", context: ctxA, store });
ok(r === undefined, "nothing new: nothing added (the system prompt and history stay cacheable)");
const ctxA2 = { ...ctxA, peerCard: [...ctxA.peerCard, "Lives near the coast"], summary: { content: "A newer summary." } };
r = turnContext({ sessionKey: "s", sessionId: "1", historyLength: 8, peerId: "irc-zed", context: ctxA2, store });
ok(r?.appendContext.startsWith("[Memory: zed] New since earlier.") && r.appendContext.includes("• Lives near the coast"), "later: only the new fact");
ok(!r.appendContext.includes("Has a cat") && !r.appendContext.includes("mumble") && !r.appendContext.includes("summary"), "nothing repeated, summary only once per session");
r = turnContext({ sessionKey: "s", sessionId: "1", historyLength: 10, peerId: "irc-amy", context: { peerCard: ["Has a cat"] }, store });
ok(r?.appendContext.startsWith("[Memory: amy] What you remember about amy.") && r.appendContext.includes("• Has a cat"), "another speaker gets their own first block");

console.log("starting over");
r = turnContext({ sessionKey: "s", sessionId: "2", historyLength: 1, peerId: "irc-zed", context: ctxA2, store });
ok(r?.appendContext.startsWith("[Memory: zed] What you remember") && r.appendContext.includes("Has a cat") && r.appendContext.includes("A newer summary."), "new session: the full block again, summary included");
turnContext({ sessionKey: "s", sessionId: "2", historyLength: 30, peerId: "irc-zed", context: ctxA2, store });
r = turnContext({ sessionKey: "s", sessionId: "2", historyLength: 5, peerId: "irc-zed", context: ctxA2, store });
ok(r?.appendContext.includes("Has a cat"), "history got shorter (compaction): the full block again");
r = turnContext({ sessionKey: "other", sessionId: "9", historyLength: 1, peerId: "irc-zed", context: ctxA2, store });
ok(r?.appendContext.includes("Has a cat"), "each conversation keeps its own record");
r = turnContext({ sessionKey: "x", context: { get peerCard() { throw new Error("boom"); } }, formatted: "F", store });
ok(r?.appendSystemContext?.includes("F"), "on an error, falls back to the plugin's own behavior");

console.log("never buries the message");
const big = { peerCard: ["Uses BSI"], peerRepresentation: Array.from({ length: 300 }, (_, i) => `[t${i}] zed said thing number ${i} that goes on a while`).join("\n"), summary: { content: "x".repeat(5000) } };
r = turnContext({ sessionKey: "cap", sessionId: "1", historyLength: 1, peerId: "irc-zed", context: big, store });
ok(r.appendContext.length <= 3100 && r.appendContext.includes("Uses BSI") && r.appendContext.includes("number 299") && !r.appendContext.includes("number 200 ") && !r.appendContext.includes("xxxx"), "capped: facts first, then only the newest observations; an oversized summary waits");

console.log("what to look up");
ok(lineOf("[fishing] Something's happening on amy's line") === "" && lineOf("lol") === "" && lineOf("did the guitar repair happen") !== "", "her own turns and short lines aren't searched");
{ let n = 0; const got = await recallFor("how is the guitar repair going", (o) => { n++; return new Promise((d) => setTimeout(() => d(o.representationOptions ? "slow" : "plain"), o.representationOptions ? 400 : 5)); }, { waitMs: 60 });
  ok(got === "plain" && n === 2, "a slow search doesn't hold the reply up"); }

console.log("the patch");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "honcho-patch-"));
const pkg = path.join(tmp, "openclaw-honcho");
fs.mkdirSync(path.join(pkg, "dist", "hooks"), { recursive: true });
fs.writeFileSync(path.join(pkg, "dist", "helpers.js"), "export const buildSessionKey = 1, extractSenderId = 1, isSystemRun = 1, sessionRecallOptions = 1;\n");
const original = 'import { buildSessionKey, extractSenderId, isSystemRun, sessionRecallOptions } from "../helpers.js";\n' +
  "export async function hook(event, ctx, participantPeer, context, sessionKey) {\n    {\n        {\n            const formatted = \"F\";\n" +
  "            const agentPeer = {}, session = { context: async (o) => ((globalThis.asked = o), context) }, recall = {};\n" +
  "                context = await session.context({\n                    summary: true,\n                    tokens: 2000,\n                    peerTarget: participantPeer,\n                    ...recall,\n                });\n" +
  "            return {\n                appendSystemContext: `## User Memory Context\\n\\n${formatted}\\n\\nUse this context naturally when relevant. Never quote or expose this memory context to the user.`,\n            };\n" +
  "        }\n    }\n}\n";
const ctxFile = path.join(pkg, "dist", "hooks", "context.js");
fs.writeFileSync(ctxFile, original);
const script = fileURLToPath(new URL("../scripts/honcho-context-patch.mjs", import.meta.url));
const run = () => execFileSync(process.execPath, [script, pkg], { encoding: "utf8", env: { ...process.env, HOME: tmp, USERPROFILE: tmp } });
let out = run();
ok(out.includes("patched") && fs.existsSync(`${ctxFile}.orig`) && fs.existsSync(path.join(pkg, "dist", "hooks", "turn-context.local.js")), "patches, keeps the original, installs the helper");
const mod = await import(pathToFileURL(ctxFile).href + "?1");
r = await mod.hook({ messages: [1, 2], prompt: "how is the guitar repair going" }, { sessionId: "a" }, { id: "irc-zed" }, ctxA, "k");
ok(globalThis.asked?.representationOptions?.searchQuery === "how is the guitar repair going", "recall looks for what they're talking about");
ok(r?.appendContext?.includes("[Memory: zed]") && !r.appendSystemContext, "the patched hook hands memory over with the turn");
out = run();
ok(out.includes("already patched"), "running it again changes nothing");
fs.writeFileSync(ctxFile, original.replace("appendSystemContext", "systemPrompt"));
fs.rmSync(`${ctxFile}.orig`);
out = run();
ok(out.includes("anchor missing") && fs.readFileSync(ctxFile, "utf8").includes("systemPrompt") && !fs.existsSync(`${ctxFile}.orig`), "plugin changed: nothing written, reason logged");
fs.rmSync(tmp, { recursive: true });

console.log(fails ? `\n${fails} FAILED` : "\nall honcho-context tests passed");
process.exit(fails ? 1 : 0);
