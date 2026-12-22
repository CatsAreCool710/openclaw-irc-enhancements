#!/usr/bin/env node
// Local patch for the openclaw-honcho plugin: hand Honcho's memory of the current speaker over with
// the turn instead of appending it to the system prompt, and only what's new (see
// honcho-turn-context.mjs). The system prompt then stays the same from turn to turn, so the
// conversation after it stays cached instead of being written again on every turn.
//
// Usage: node honcho-context-patch.mjs [path/to/openclaw-honcho]   (default: found under ~/.openclaw/npm)
// Safe to run any number of times. All-or-nothing: if an anchor is missing (the plugin changed),
// nothing is written and the reason is logged, and the plugin keeps working as it shipped. Run it
// before the gateway starts (ExecStartPre), since plugin updates overwrite it.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const MARK = "/*openclaw-honcho-context-patch v2*/";
const ANY_MARK = "openclaw-honcho-context-patch";
const here = path.dirname(fileURLToPath(import.meta.url));
const logFile = path.join(os.homedir(), ".openclaw", "local-patches", "apply.log");
const log = (msg) => {
  const line = `${new Date().toISOString()} honcho-context: ${msg}`;
  console.log(line);
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, line + "\n"); } catch {}
};

function findPlugin() {
  const root = path.join(os.homedir(), ".openclaw", "npm", "projects");
  const hits = [];
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const p = path.join(root, d, "node_modules", "@honcho-ai", "openclaw-honcho");
    if (fs.existsSync(path.join(p, "dist", "hooks", "context.js"))) hits.push(p);
  }
  // newest install wins if there are several
  return hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

const pkg = process.argv[2] || findPlugin();
const file = pkg && path.join(pkg, "dist", "hooks", "context.js");
if (!file || !fs.existsSync(file)) { log("openclaw-honcho not found; nothing done"); process.exit(0); }
const helperSrc = path.join(here, "honcho-turn-context.mjs");
const helperDst = path.join(path.dirname(file), "turn-context.local.js");

// The bot doesn't need a memory of itself: with observeMe on, Honcho studied its own game lines too
// (a third of everything it had learned). Its own file, so a miss here doesn't stop the rest.
try {
  const cap = path.join(path.dirname(file), "capture.js");
  const c = fs.readFileSync(cap, "utf8"), from = "[agentPeer.id, { observeMe: true, observeOthers: true }],";
  if (c.includes("/*openclaw-honcho-self*/")) log("capture.js already patched");
  else if (c.split(from).length !== 2) log("anchor not found once in capture.js (openclaw-honcho changed?); nothing written there");
  else {
    if (!fs.existsSync(`${cap}.orig`)) fs.copyFileSync(cap, `${cap}.orig`);
    fs.writeFileSync(`${cap}.tmp`, c.replace(from, "[agentPeer.id, { observeMe: false, observeOthers: true }], /*openclaw-honcho-self*/"));
    fs.renameSync(`${cap}.tmp`, cap);
    log("patched capture.js: the bot itself isn't studied");
  }
} catch (e) { log(`capture.js: ${e.message}`); }

const edits = [
  {
    find: "                context = await session.context({\n                    summary: true,\n                    tokens: 2000,\n                    peerTarget: participantPeer,",
    put: "                context = await __recallFor(event.prompt, (extra) => session.context({\n                    summary: true,\n                    tokens: 2000,\n                    ...extra,\n                    peerTarget: participantPeer,",
  },
  {
    find: "                    ...recall,\n                });",
    put: "                    ...recall,\n                }));",
  },
  {
    find: 'import { buildSessionKey, extractSenderId, isSystemRun, sessionRecallOptions } from "../helpers.js";\n',
    put: 'import { buildSessionKey, extractSenderId, isSystemRun, sessionRecallOptions } from "../helpers.js";\n' +
      `import { turnContext as __turnContext, recallFor as __recallFor } from "./turn-context.local.js"; ${MARK}\n`,
  },
  {
    find: "            return {\n                appendSystemContext: `## User Memory Context\\n\\n${formatted}\\n\\nUse this context naturally when relevant. Never quote or expose this memory context to the user.`,\n            };\n",
    put: `            ${MARK}\n            return __turnContext({ sessionKey, sessionId: ctx.sessionId, historyLength: Array.isArray(event.messages) ? event.messages.length : undefined, peerId: participantPeer?.id, context, formatted });\n`,
  },
];

let s = fs.readFileSync(file, "utf8");
const helper = fs.readFileSync(helperSrc, "utf8");
const helperCurrent = fs.existsSync(helperDst) && fs.readFileSync(helperDst, "utf8") === helper;
if (s.includes(MARK) && helperCurrent) { log(`${path.basename(file)} already patched`); process.exit(0); }
if (s.includes(MARK)) {
  fs.writeFileSync(`${helperDst}.tmp`, helper);
  fs.renameSync(`${helperDst}.tmp`, helperDst);
  log("updated turn-context.local.js");
  process.exit(0);
}
if (s.includes(ANY_MARK)) {
  if (!fs.existsSync(`${file}.orig`)) { log("older patch but no .orig copy; nothing written"); process.exit(0); }
  s = fs.readFileSync(`${file}.orig`, "utf8");
  log("upgrading an older patch (starting from the .orig copy)");
}
for (const e of edits) {
  const at = s.indexOf(e.find);
  if (at < 0 || s.indexOf(e.find, at + 1) >= 0) {
    log(`anchor ${at < 0 ? "missing" : "not unique"} in context.js (openclaw-honcho changed?): ${JSON.stringify(e.find.slice(0, 70))}; nothing written`);
    process.exit(0);
  }
  s = s.slice(0, at) + e.put + s.slice(at + e.find.length);
}
fs.writeFileSync(`${helperDst}.tmp`, helper);
fs.renameSync(`${helperDst}.tmp`, helperDst);
if (!fs.existsSync(`${file}.orig`)) fs.copyFileSync(file, `${file}.orig`);
fs.writeFileSync(`${file}.tmp`, s);
fs.renameSync(`${file}.tmp`, file);
log(`patched ${file} (original kept as context.js.orig)`);
