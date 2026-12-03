// honcho-forget against a fake Honcho server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hcli-"));
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "honcho-forget.mjs");

let facts = [
  { id: "d1", observer_id: "agent-main", observed_id: "irc-dave", content: "dave is moving to Oslo" },
  { id: "d2", observer_id: "agent-main", observed_id: "irc-dave", content: "dave likes chess" },
  { id: "a1", observer_id: "agent-main", observed_id: "irc-amy", content: "amy likes tea" },
];
const peers = ["agent-main", "irc-dave", "irc-amy"];
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  let body = "";
  req.on("data", (c) => (body += c)).on("end", () => {
    if (req.method === "DELETE") { const id = u.pathname.split("/").pop(); facts = facts.filter((f) => f.id !== id); return res.end(); }
    const page = Number(u.searchParams.get("page") || 1), size = Number(u.searchParams.get("size") || 50);
    let all = [];
    if (u.pathname.endsWith("/peers/list")) all = peers.map((id) => ({ id }));
    else { const [k, v] = Object.entries(JSON.parse(body || "{}").filters ?? {})[0] ?? []; all = facts.filter((f) => !k || f[k] === v); }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ items: all.slice((page - 1) * size, page * size), total: all.length, page, size, pages: Math.max(1, Math.ceil(all.length / size)) }));
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${srv.address().port}`;
const run = (...a) => new Promise((r) => execFile(process.execPath, [script, "--url", url, "--workspace", "ws", "--peers-file", path.join(dir, "none.json"), ...a],
  { env: { ...process.env, HOME: dir, USERPROFILE: dir } }, (err, out) => r(String(out))));

console.log("honcho-forget");
ok((await run("--peers")).includes("irc-dave                     2 facts"), "--peers lists people with counts");
let o = await run("dave");
ok(o.includes("2 facts") && o.includes("Nothing deleted") && facts.length === 3, "default only shows");
o = await run("agent-main", "--yes");
ok(o.includes("is the bot itself") && facts.length === 3, "refuses to wipe the bot's own facts without --match");
o = await run("dave", "--match", "MOVING", "--yes");
ok(o.includes("Deleted 1 of 1") && facts.map((f) => f.id).join() === "d2,a1", "--match deletes only matching facts");
o = await run("irc-amy", "--yes");
ok(o.includes("Deleted 1 of 1") && facts.map((f) => f.id).join() === "d2", "peer ids work too");
ok((await run("nobody-here")).includes("no profile"), "unknown names are reported");

srv.close();
fs.rmSync(dir, { recursive: true });
console.log(fails ? `${fails} FAILED` : "all honcho-forget tests passed");
process.exit(fails ? 1 : 0);
