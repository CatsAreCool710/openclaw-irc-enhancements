import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChannelLog } from "../lib/chanlog.js";
import { PeerSync, peerIdFor } from "../lib/peers.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chanlog-"));
let t = Date.UTC(2026, 11, 1, 20, 0, 0);
const clock = () => t;
let L = new ChannelLog({ dir, logDays: 30, timeZone: "America/Anchorage", now: clock });
const say = (nick, text, dt = 60) => { t += dt * 1000; L.add({ chan: "#c", nick, text }); };

console.log("log, seen, search");
say("alice", "I got a new keyboard today");
say("bob", "nice, which switches?");
say("alice", "browns, they are quiet");
say("dave", "anyone watching the game tonight");
ok(L.seen("ALICE").text.includes("browns, they are quiet"), "seen is case-insensitive and returns the last line");
ok(!L.seen("nobody").found, "unknown nick not seen");
ok(L.search({ nick: "alice" }).count === 2, "search by nick");
ok(L.search({ query: "keyboard new" }).text.includes("<alice> I got a new keyboard"), "search by words (all must match)");
ok(L.search({ nick: "bob", query: "keyboard" }).count === 0, "nick + words combine");
ok(/\[2026-12-01 1\d:\d\d\]/.test(L.search({ nick: "dave" }).text), "times shown in local time zone");
L.add({ chan: "#c", nick: "eve", text: "line\nwith\u0007junk" });
ok(L.search({ nick: "eve" }).text.endsWith("line with junk"), "control chars and newlines stripped");

console.log("persistence and pruning");
const L2 = new ChannelLog({ dir, logDays: 30, timeZone: "America/Anchorage", now: clock });
ok(L2.search({ nick: "alice" }).count === 2, "log reloads from disk");
t += 31 * 86_400_000;
const L3 = new ChannelLog({ dir, logDays: 30, timeZone: "America/Anchorage", now: clock });
ok(L3.search({}).count === 0, "lines older than logDays are pruned on load");
ok(fs.readFileSync(path.join(dir, "channel-log.jsonl"), "utf8").trim() === "", "pruned file rewritten");

console.log("tell");
const T = L3; L = L3;
ok(T.addTell({ from: "alice", to: "bob", message: "your package came" }).ok, "tell saved");
ok(!T.addTell({ from: "alice", to: "not a nick!", message: "x y" }).ok, "bad nick rejected");
T.addTell({ from: "alice", to: "bob", message: "two" });
T.addTell({ from: "alice", to: "bob", message: "three" });
ok(!T.addTell({ from: "alice", to: "bob", message: "four" }).ok, "max 3 per sender per recipient");
ok(T.hasTells("BOB"), "hasTells case-insensitive");
const got = T.takeTells("bob");
ok(got.length === 3 && got[0].msg === "your package came" && got[0].when, "takeTells returns all with age");
ok(!T.hasTells("bob"), "tells consumed once");
ok(JSON.parse(fs.readFileSync(path.join(dir, "tells.json"), "utf8")).length === 0, "tells persisted");

console.log("quotes");
say("carol", "my cat thinks the printer is a god");
ok(T.addQuote({ nick: "carol", words: "PRINTER is a god", addedBy: "bob" }).ok, "quote from real log line");
ok(T.addQuote({ nick: "carol", words: "printer", addedBy: "bob" }).message.includes("already"), "duplicate quote refused");
ok(!T.addQuote({ nick: "carol", words: "I love bob", addedBy: "bob" }).ok, "can't quote what wasn't said");
ok(T.quote({ nick: "carol" }).message.includes("<carol> my cat thinks"), "fetch quote by nick");
ok(T.deleteQuote(1).ok && !T.quote({}).ok, "delete quote");

console.log("karma");
say("dave", "hello");
ok(T.karmaFromLine({ giver: "carol", text: "dave++ thanks", botNick: "Echo" }).length === 1, "dave++ counts");
ok(T.karmaFromLine({ giver: "carol", text: "dave++", botNick: "Echo" }).length === 0, "same giver->target throttled");
ok(T.karmaFromLine({ giver: "dave", text: "dave++", botNick: "Echo" }).length === 0, "no self karma");
ok(T.karmaFromLine({ giver: "dave", text: "stranger++", botNick: "Echo" }).length === 0, "unknown nicks ignored");
ok(T.karmaFromLine({ giver: "dave", text: "Echo++ good bot", botNick: "Echo" }).length === 1, "bot can get karma");
ok(T.karmaFromLine({ giver: "dave", text: "c++ is hard", botNick: "Echo" }).length === 0, "c++ isn't karma");
ok(T.karmaOf("DAVE") === "dave has 1 karma.", "karma lookup");
ok(T.karmaOf().startsWith("Top karma:"), "top karma");

console.log("honcho peer sync");
const pf = path.join(dir, "honcho", "openclaw-peers.json");
const owner = "Alice!alice@home.example";
const P = new PeerSync({ file: pf, ownerMasks: [owner] });
ok(peerIdFor("Wei[rd]|Nick") === "irc-wei_rd__nick", "peer id sanitized for Honcho");
P.ensure([owner, "bob!b@1.2.3.4", "alice!evil@elsewhere"]);
let f = JSON.parse(fs.readFileSync(pf, "utf8"));
ok(f.peers[owner] === "irc-alice", "owner mask -> owner peer");
ok(f.peers["bob!b@1.2.3.4"] === "irc-bob", "regular nick -> per-nick peer");
ok(!("alice!evil@elsewhere" in f.peers), "owner nick from another mask left unmapped");
ok(f.defaultUnknownPolicy === "per-sender", "keeps per-sender policy");
fs.writeFileSync(pf, JSON.stringify({ version: 1, defaultUnknownPolicy: "per-sender", peers: { ...f.peers, "bob!b@5.6.7.8": "custom" } }));
new PeerSync({ file: pf, ownerMasks: [owner] }).ensure(["bob!b@5.6.7.8", "bob!b@9.9.9.9"]);
f = JSON.parse(fs.readFileSync(pf, "utf8"));
ok(f.peers["bob!b@5.6.7.8"] === "custom", "existing hand-made mapping not overwritten");
ok(f.peers["bob!b@9.9.9.9"] === "irc-bob", "new host for bob joins the same peer");

fs.rmSync(dir, { recursive: true });
console.log(fails ? `${fails} FAILED` : "all chanlog tests passed");
process.exit(fails ? 1 : 0);
