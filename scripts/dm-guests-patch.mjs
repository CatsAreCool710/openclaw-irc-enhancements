#!/usr/bin/env node
// Local patch for OpenClaw's IRC plugin: private messages from people who are in the bot's channel.
//
// With dmPolicy "allowlist", only allowFrom (the owners) can message the bot privately; everyone else
// is dropped without a word. "open" lets anyone on the whole network in, and makes them all count as
// allowed for owner commands. This patch adds a middle way:
//   1. A private message from someone who isn't on allowFrom is let in when irc-enhancements says they're
//      in one of the bot's channels right now (and not ignored). They're still not owners: owner
//      commands stay blocked for them.
//   2. In private, anyone not on allowFrom gets the same tools as in the channel: the first channel's
//      toolsBySender["*"] (or its tools). Owners are unchanged. If there's no channel policy at all,
//      they get no tools rather than all of them.
//
// Safe to run any number of times. All-or-nothing per file: if an anchor is missing (OpenClaw changed
// the code), that file isn't touched and the reason is logged. Run from ExecStartPre, after the other
// IRC patches.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const MARK = "/*irc-enhancements dm-guests v1*/";
const dir = process.argv[2] || path.join(os.homedir(), ".openclaw", "extensions", "irc", "dist", ".setup");
const logFile = path.join(os.homedir(), ".openclaw", "local-patches", "apply.log");
const log = (msg) => {
  const line = `${new Date().toISOString()} dm-guests: ${msg}`;
  console.log(line);
  try { fs.appendFileSync(logFile, line + "\n"); } catch {}
};
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.mjs$/.test(f)) : [];
const find = (needle) => files.find((f) => fs.readFileSync(path.join(dir, f), "utf8").includes(needle));

// both edits or neither: letting people in without limiting their tools would be worse than nothing
let failed = false;
const ready = [];
function patch(name, edits) {
  if (!name) { failed = true; return log(`IRC plugin file not found in ${dir}; nothing done`); }
  const file = path.join(dir, name);
  let s = fs.readFileSync(file, "utf8");
  if (s.includes(MARK)) return log(`${name} already patched`);
  for (const e of edits) {
    const n = s.split(e.find).length - 1;
    if (n !== 1) failed = true;
    if (n !== 1) return log(`${name}: anchor found ${n} times (OpenClaw changed?); nothing written: ${JSON.stringify(e.find.slice(0, 70))}`);
    s = s.replace(e.find, () => e.put);
  }
  ready.push(() => write(name, file, s));
}
function write(name, file, s) {
  fs.copyFileSync(file, `${file}.pre-dm-guests`);
  fs.writeFileSync(`${file}.tmp`, s);
  fs.renameSync(`${file}.tmp`, file);
  log(`patched ${name} (previous copy kept as ${name}.pre-dm-guests)`);
}

// 1. letting them in (the message handler)
patch(find("const commandAuthorized = access.commandAccess.authorized;"), [
  {
    find: "\t\t\tconst commandAuthorized = access.commandAccess.authorized;\n\t\t\tif (access.ingress.admission === \"pairing-required\") {",
    put: "\t\t\tconst commandAuthorized = access.commandAccess.authorized;\n" +
      `\t\t\tconst dmGuest = !message.isGroup && access.ingress.admission !== "dispatch" && globalThis[Symbol.for("openclaw.irc-enhancements.dmGuest")]?.(message.senderNick) === true; ${MARK}\n` +
      "\t\t\tif (dmGuest) runtime.log?.(`irc: DM from ${senderDisplay} let in (in the channel)`);\n" +
      "\t\t\tif (!dmGuest && access.ingress.admission === \"pairing-required\") {",
  },
  {
    find: "\t\t\tif (access.ingress.admission !== \"dispatch\") {",
    put: "\t\t\tif (!dmGuest && access.ingress.admission !== \"dispatch\") {",
  },
]);

// 2. their tools in private (the plugin's security adapter)
patch(find("\tsecurity: {\n\t\tresolveDmPolicy: resolveIrcDmPolicy,\n\t\tcollectWarnings: collectIrcSecurityWarnings"), [
  {
    find: "\tsecurity: {\n\t\tresolveDmPolicy: resolveIrcDmPolicy,\n\t\tcollectWarnings: collectIrcSecurityWarnings\n\t},",
    put: "\tsecurity: {\n\t\tresolveDmPolicy: resolveIrcDmPolicy,\n\t\tcollectWarnings: collectIrcSecurityWarnings,\n" +
      `\t\tresolveDirectToolPolicy: ({ cfg, accountId, senderId, senderName }) => { ${MARK}\n` +
      "\t\t\tconst account = resolveIrcAccount({ cfg, accountId });\n" +
      "\t\t\tconst owners = (account.config.allowFrom ?? []).map((e) => String(e).toLowerCase());\n" +
      "\t\t\tif (owners.includes(\"*\") || [senderId, senderName].some((x) => x && owners.includes(String(x).toLowerCase()))) return;\n" +
      "\t\t\tconst groups = account.config.groups ?? {};\n" +
      "\t\t\tconst chan = (account.config.channels ?? [])[0] ?? Object.keys(groups)[0];\n" +
      "\t\t\tconst g = chan ? groups[chan] ?? groups[String(chan).toLowerCase()] : null;\n" +
      "\t\t\treturn g?.toolsBySender?.[\"*\"] ?? g?.tools ?? { allow: [\"__no_tools_for_dm_guests__\"] };\n" +
      "\t\t}\n\t},",
  },
]);

if (failed && ready.length) log("one of the two edits doesn't fit this OpenClaw, so neither was written");
else for (const w of ready) w();
