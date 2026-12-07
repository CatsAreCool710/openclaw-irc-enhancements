#!/usr/bin/env node
// Local patch for OpenClaw's IRC plugin: real /me actions.
//
// OpenClaw strips IRC control characters from everything it sends, so a reply the model writes as
// "/me waves" or "ACTION waves" reaches the channel as literal text ("Bot: ACTION waves").
// This patch makes sendPrivmsg recognise a reply that STARTS with "/me " or "ACTION " and send it as
// a CTCP ACTION ("* Bot waves"), splitting long ones into several actions like normal lines.
// Anything else is sent exactly as before. It also sets a flag that irc-enhancements checks before
// offering features that need real actions (`slap).
//
// Safe to run any number of times. All-or-nothing: if an anchor is missing (OpenClaw changed the
// code), nothing is written and the reason is logged. Run before the gateway starts (ExecStartPre).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const MARK = "/*openclaw-irc-actions-patch v1*/";
// set when the patched module loads, so plugins can tell real /me actions work
const FLAG = 'globalThis[Symbol.for("openclaw.irc.actionsPatched")] = true; /*openclaw-irc-actions-flag*/\n';
const dir = process.argv[2] || path.join(os.homedir(), ".openclaw", "extensions", "irc", "dist", ".setup");
const logFile = path.join(os.homedir(), ".openclaw", "local-patches", "apply.log");
const log = (msg) => {
  const line = `${new Date().toISOString()} irc-actions: ${msg}`;
  console.log(line);
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, line + "\n"); } catch {}
};

const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const name = files.find((f) => /^channel-[A-Za-z0-9_-]+\.mjs$/.test(f)
  && fs.readFileSync(path.join(dir, f), "utf8").includes("const sendPrivmsg = async (target, text, replyTo) => {"));
if (!name) { log(`sendPrivmsg not found in ${dir}; nothing done`); process.exit(0); }
const file = path.join(dir, name);
let s = fs.readFileSync(file, "utf8");
if (s.includes(MARK)) {
  if (s.includes("openclaw-irc-actions-flag")) { log(`${name} already patched`); process.exit(0); }
  fs.writeFileSync(file, FLAG + s); // patched by an earlier version: just add the flag
  log(`${name} already patched; added the flag`);
  process.exit(0);
}

const start = s.indexOf("const sendPrivmsg = async (target, text, replyTo) => {");
const edits = [
  {
    find: "\t\tconst cleaned = sanitizeIrcOutboundText(message);\n",
    put: "\t\tlet cleaned = sanitizeIrcOutboundText(message);\n" +
      `\t\tconst __act = /^(?:\\/[Mm][Ee]|ACTION)\\s+([\\s\\S]+)$/.exec(cleaned); if (__act) cleaned = __act[1].trim(); ${MARK}\n`,
  },
  {
    find: "\t\tconst maxChunkBytes = IRC_MAX_LINE_BYTES - lineOverheadBytes;\n",
    put: `\t\tconst maxChunkBytes = IRC_MAX_LINE_BYTES - lineOverheadBytes - (__act ? 9 : 0); ${MARK}\n`,
  },
  {
    find: "\t\tlet remaining = replyTo ? ",
    put: `\t\tlet remaining = replyTo && !__act ? `,
  },
  {
    find: "\t\t\t\tsendRaw(`PRIVMSG ${normalizedTarget} :${chunk}`);\n",
    put: "\t\t\t\tsendRaw(`PRIVMSG ${normalizedTarget} :${__act ? `\\u0001ACTION ${chunk}\\u0001` : chunk}`); " + MARK + "\n",
  },
];

let t = s;
for (const e of edits) {
  const at = t.indexOf(e.find, start);
  if (at < 0) { log(`anchor missing in ${name}: ${JSON.stringify(e.find.trim().slice(0, 60))}; nothing written`); process.exit(0); }
  t = t.slice(0, at) + e.put + t.slice(at + e.find.length);
}
const bak = file + ".pre-actions";
if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
fs.writeFileSync(file, FLAG + t);
log(`${name} patched (backup ${path.basename(bak)})`);
