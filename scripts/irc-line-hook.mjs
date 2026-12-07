#!/usr/bin/env node
// Local patch for OpenClaw's IRC plugin: lets local plugins listen to the lines the bot's own live
// connection receives (read only). The client gets __onLine(fn): fn(line, currentNick) is called for
// every parsed line ({ prefix, command, params, trailing }), and it returns a function to stop.
// A listener that throws is ignored; nothing it does changes how OpenClaw handles the line.
// irc-enhancements uses it to know the bot's own channel status (is it an operator?).
//
// Additive, with its own marker, so it never disturbs the other local patches on the same file.
// Safe to run any number of times. All-or-nothing: if any anchor is missing (OpenClaw changed the
// code), nothing is written and the reason is logged. Run before the gateway starts (ExecStartPre).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const MARK = "/*openclaw-line-hook-patch v1*/";
const dir = process.argv[2] || path.join(os.homedir(), ".openclaw", "extensions", "irc", "dist", ".setup");
const logFile = path.join(os.homedir(), ".openclaw", "local-patches", "apply.log");
const log = (msg) => {
  const line = `${new Date().toISOString()} irc-line-hook: ${msg}`;
  console.log(line);
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, line + "\n"); } catch {}
};

const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const name = files.find((f) => /^channel-[A-Za-z0-9_-]+\.mjs$/.test(f) && !f.startsWith("channel-runtime-") && !f.startsWith("channel-plugin-api-")
  && fs.readFileSync(path.join(dir, f), "utf8").includes("async function connectIrcClient("));
if (!name) { log(`IRC client file not found in ${dir}; nothing done`); process.exit(0); }
const file = path.join(dir, name);
let s = fs.readFileSync(file, "utf8");
if (s.includes(MARK)) { log(`${name} already patched`); process.exit(0); }

const AFTER = "async function connectIrcClient(";
const edits = [
  { find: "\tlet currentNick = desiredNick;\n\tlet ready = false;\n",
    put: `\tlet currentNick = desiredNick;\n\tlet ready = false;\n\tconst __lineHooks = new Set(); ${MARK}\n` },
  { find: "\t\t\tconst line = parseIrcLine(rawLine);\n\t\t\tif (!line) continue;\n",
    put: `\t\t\tconst line = parseIrcLine(rawLine);\n\t\t\tif (!line) continue;\n\t\t\tfor (const __h of __lineHooks) { try { __h(line, currentNick); } catch {} } ${MARK}\n` },
  { find: "\t\tisReady: () => ready && !closed,\n",
    put: `\t\t__onLine: (fn) => { if (typeof fn !== "function") return () => {}; __lineHooks.add(fn); return () => { __lineHooks.delete(fn); }; }, ${MARK}\n\t\tisReady: () => ready && !closed,\n` },
];
const start = s.indexOf(AFTER);
if (start < 0) { log(`no ${AFTER} in ${name}; nothing written`); process.exit(0); }
for (const e of edits) {
  const at = s.indexOf(e.find, start);
  if (at < 0) { log(`anchor missing in ${name} (OpenClaw changed this code?): ${JSON.stringify(e.find.slice(0, 70))}; nothing written`); process.exit(0); }
  s = s.slice(0, at) + e.put + s.slice(at + e.find.length);
}
const backup = `${file}.pre-line-hook`;
if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
fs.writeFileSync(`${file}.tmp`, s);
fs.renameSync(`${file}.tmp`, file);
log(`patched ${name} (before: ${path.basename(backup)})`);
