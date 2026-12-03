#!/usr/bin/env node
// Local patch for OpenClaw's IRC plugin: proactive sends (scheduled checks, cron, the message tool)
// go out on the bot's live connection instead of a one-off second connection, which takes a
// fallback nick like "Juniper_" while the bot is online.
//
//  - channel-runtime-*.mjs (the monitor): registers its live client per account in
//    globalThis[Symbol.for("openclaw.irc.liveClients")], and removes it on disconnect and stop.
//  - channel-*.mjs (outbound send): uses the live client when it's ready and the target is a DM or
//    one of the account's configured channels; then it skips the JOIN and doesn't QUIT afterwards.
//    Anything else works exactly as before.
//  - the client gets __sendLine(line): a raw line on the live connection (CR, LF and NUL removed),
//    so local plugins can send NOTICEs and IRC colors as the bot (OpenClaw's own sends strip both).
//
// Safe to run any number of times. All-or-nothing: if any anchor is missing (OpenClaw changed the
// code), nothing is written and the reason is logged. Run before the gateway starts (ExecStartPre).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const MARK = "/*openclaw-live-send-patch v2*/";
const ANY_MARK = "openclaw-live-send-patch"; // an older version: start again from the .orig copy
const dir = process.argv[2] || path.join(os.homedir(), ".openclaw", "extensions", "irc", "dist", ".setup");
const logFile = path.join(os.homedir(), ".openclaw", "local-patches", "apply.log");
const log = (msg) => {
  const line = `${new Date().toISOString()} irc-live-send: ${msg}`;
  console.log(line);
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, line + "\n"); } catch {}
};

const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const runtimeName = files.find((f) => /^channel-runtime-.*\.mjs$/.test(f));
const outboundName = files.find((f) => /^channel-[A-Za-z0-9_-]+\.mjs$/.test(f) && !f.startsWith("channel-runtime-") && !f.startsWith("channel-plugin-api-")
  && fs.readFileSync(path.join(dir, f), "utf8").includes("async function sendIrcMessages("));
if (!runtimeName || !outboundName) { log(`IRC plugin files not found in ${dir}; nothing done`); process.exit(0); }

const REG = 'globalThis[Symbol.for("openclaw.irc.liveClients")]';
const edits = {
  [runtimeName]: [
    {
      find: "\t\tclient = nextClient;\n\t\tactiveConnectionEpoch = ingressConnection.connectionEpoch;\n",
      put: `\t\tclient = nextClient;\n\t\tactiveConnectionEpoch = ingressConnection.connectionEpoch;\n\t\t(${REG} ??= new Map()).set(account.accountId, nextClient); ${MARK}\n`,
    },
    {
      find: "\t\t\t\tclient = null;\n\t\t\t\topts.statusSink?.({ lastDisconnect: { at: Date.now() } });",
      put: `\t\t\t\tclient = null;\n\t\t\t\tif (${REG}?.get(account.accountId) === nextClient) ${REG}.delete(account.accountId); ${MARK}\n\t\t\t\topts.statusSink?.({ lastDisconnect: { at: Date.now() } });`,
    },
    {
      find: "\t\t\tclient?.quit(\"shutdown\");\n\t\t\tclient = null;\n\t\t\tactiveConnectionEpoch = null;",
      put: `\t\t\tif (client && ${REG}?.get(account.accountId) === client) ${REG}.delete(account.accountId); ${MARK}\n\t\t\tclient?.quit("shutdown");\n\t\t\tclient = null;\n\t\t\tactiveConnectionEpoch = null;`,
    },
  ],
  [outboundName]: [
    {
      find: "async function sendIrcMessages(to, text, opts, planMessages",
      put: `globalThis[Symbol.for("openclaw.irc.liveSendPatched")] = true; ${MARK}\nasync function sendIrcMessages(to, text, opts, planMessages`,
    },
    {
      find: "\tconst client = await connectIrcClient(buildIrcConnectOptions(account, {\n\t\tconnectTimeoutMs: 12e3,\n\t\tabortSignal: opts.abortSignal\n\t}));",
      put: `\t${MARK}\n\tconst __liveClient = ${REG}?.get(account.accountId);\n` +
        "\tconst __isChan = target.startsWith(\"#\") || target.startsWith(\"&\");\n" +
        "\tconst __useLive = Boolean(__liveClient?.isReady?.()) && (!__isChan || (account.config.channels ?? []).some((c) => String(c).toLowerCase() === target.toLowerCase()));\n" +
        "\tconst client = __useLive ? __liveClient : await connectIrcClient(buildIrcConnectOptions(account, {\n\t\tconnectTimeoutMs: 12e3,\n\t\tabortSignal: opts.abortSignal\n\t}));",
    },
    // within sendIrcMessages only (it's the first client.join(target) after the function starts)
    { find: "\t\t\tclient.join(target);\n", put: `\t\t\tif (!__useLive) client.join(target); ${MARK}\n`, after: "async function sendIrcMessages(" },
    { find: "\t} finally {\n\t\tclient.quit(\"sent\");\n\t}", put: `\t} finally {\n\t\tif (!__useLive) client.quit("sent"); ${MARK}\n\t}`, after: "async function sendIrcMessages(" },
    {
      find: "\t\tisReady: () => ready && !closed,\n\t\tjoin,\n\t\tsendPrivmsg,\n",
      put: "\t\tisReady: () => ready && !closed,\n\t\tjoin,\n\t\tsendPrivmsg,\n" +
        `\t\t__sendLine: (line) => { if (!ready || closed) throw new Error("IRC connection not ready"); sendRaw(String(line).replace(/[\\r\\n\\0]+/g, " ")); }, ${MARK}\n`,
    },
  ],
};

const out = {};
for (const [name, list] of Object.entries(edits)) {
  const file = path.join(dir, name);
  let s = fs.readFileSync(file, "utf8");
  if (s.includes(MARK)) { log(`${name} already patched`); continue; }
  if (s.includes(ANY_MARK)) {
    if (!fs.existsSync(`${file}.orig`)) { log(`${name} has an older patch but no .orig copy; nothing written`); process.exit(0); }
    s = fs.readFileSync(`${file}.orig`, "utf8");
    log(`${name}: upgrading an older patch (starting from the .orig copy)`);
  }
  for (const e of list) {
    const from = e.after ? s.indexOf(e.after) : 0;
    const at = from < 0 ? -1 : s.indexOf(e.find, from);
    if (at < 0) { log(`anchor missing in ${name} (OpenClaw changed this code?): ${JSON.stringify(e.find.slice(0, 70))}; nothing written`); process.exit(0); }
    s = s.slice(0, at) + e.put + s.slice(at + e.find.length);
  }
  out[file] = s;
}
for (const [file, s] of Object.entries(out)) {
  if (!fs.existsSync(`${file}.orig`)) fs.copyFileSync(file, `${file}.orig`);
  fs.writeFileSync(`${file}.tmp`, s);
  fs.renameSync(`${file}.tmp`, file);
  log(`patched ${path.basename(file)} (original kept as .orig)`);
}
