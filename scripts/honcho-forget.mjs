#!/usr/bin/env node
// honcho-forget: list or delete the facts Honcho has learned about people.
//
//   node scripts/honcho-forget.mjs --peers                 everyone Honcho knows, with fact counts
//   node scripts/honcho-forget.mjs dave                    show dave's facts (nothing is deleted)
//   node scripts/honcho-forget.mjs dave --match "moving"   only facts containing "moving"
//   node scripts/honcho-forget.mjs dave --yes              delete them
//
// A name can be an IRC nick (looked up in the peers file, as irc-enhancements maps them) or a
// Honcho peer id like irc-dave. Honcho's address and workspace come from the openclaw-honcho
// plugin's settings in ~/.openclaw/openclaw.json unless given with --url and --workspace; an API
// key, if your Honcho needs one, from HONCHO_API_KEY or that plugin's settings. The raw messages
// stay in Honcho (it can only delete a whole session); only what it learned from them is removed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HonchoMemory } from "../lib/honcho.js";
import { PeerSync } from "../lib/peers.js";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const bool = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
if (bool("--help") || bool("-h")) { console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n")); process.exit(0); }

let hp = {};
try {
  const conf = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".openclaw", "openclaw.json"), "utf8"));
  hp = conf?.plugins?.entries?.["openclaw-honcho"]?.config ?? {};
} catch { /* defaults below */ }

const url = flag("--url") || hp.baseUrl || "http://127.0.0.1:8000";
const workspace = flag("--workspace") || hp.workspaceId || "openclaw";
const peersFile = flag("--peers-file") || path.join(os.homedir(), ".honcho", "openclaw-peers.json");
const match = flag("--match");
const yes = bool("--yes");
const listPeers = bool("--peers");
const H = new HonchoMemory({ url, workspace, apiKey: process.env.HONCHO_API_KEY || hp.apiKey });
const short = (s, n = 160) => { const t = String(s ?? "").replace(/\s+/g, " "); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

try {
  if (listPeers) {
    console.log(`Honcho ${url}, workspace ${workspace}:`);
    for (const id of await H.peers()) console.log(`  ${id.padEnd(28)} ${(await H.conclusions(id)).length} facts`);
    process.exit(0);
  }
  if (!args.length) { console.error("Name someone (a nick or peer id), or use --peers. --help for more."); process.exit(2); }

  const ps = new PeerSync({ file: peersFile });
  const known = new Set(await H.peers());
  let total = 0, deleted = 0, failed = 0;
  for (const name of args) {
    const ids = known.has(name) ? [name] : ps.peerIdsOf(name).filter((id) => known.has(id));
    if (!ids.length) { console.log(`${name}: Honcho has no profile for this name.`); continue; }
    for (const id of ids) {
      if (/^agent-/.test(id) && !match) { console.log(`${id} is the bot itself: its facts cover everyone. Use --match to pick specific ones.`); continue; }
      let facts = await H.conclusions(id);
      if (match) facts = facts.filter((c) => String(c.content ?? "").toLowerCase().includes(match.toLowerCase()));
      console.log(`${name} (${id}): ${facts.length} fact${facts.length === 1 ? "" : "s"}${match ? ` containing "${match}"` : ""}`);
      for (const c of facts) {
        const from = c.observer_id === id ? `as seen by ${id}, about ${c.observed_id}` : `${c.observer_id} about ${c.observed_id}`;
        console.log(`  - [${from}] ${short(c.content)}`);
        if (yes) { try { await H.deleteConclusion(c.id); deleted++; } catch (e) { failed++; console.log(`    could not delete: ${e.message}`); } }
      }
      total += facts.length;
    }
  }
  if (yes) console.log(`Deleted ${deleted} of ${total} facts${failed ? `; ${failed} failed` : ""}.`);
  else if (total) console.log(`Nothing deleted. Add --yes to delete ${total === 1 ? "it" : `these ${total}`}.`);
} catch (e) {
  console.error(`Couldn't reach Honcho at ${url}: ${e.message}`);
  process.exit(1);
}
