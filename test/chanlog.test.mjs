import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChannelLog, notReallyAround } from "../lib/chanlog.js";
import { LinkVectors } from "../lib/linkvec.js";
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

console.log("search totals and limit");
for (let i = 0; i < 40; i++) say("dane", i % 10 === 0 ? "peeshcat and peeshblanket" : `peesh number ${i}`);
const ps = L.search({ nick: "dane", query: "peesh*" });
ok(ps.count === 40, "count is the real total, not the lines shown");
ok(ps.mentions === 44, "single-word query counts every appearance (peeshcat + peeshblanket twice)");
ok(ps.text.split("\n").length === 16 && /^40 matching lines \(44 times "peesh" in all\) since .*log starts; showing the newest 15\.$/.test(ps.text.split("\n")[0]),
  "header gives total, appearances, log start and how many are shown");
ok(ps.text.endsWith("peesh number 39"), "newest lines shown, oldest first");
ok(L.search({ nick: "dane", query: "peesh", limit: 200 }).text.split("\n").length === 31, "limit is capped at 30");
ok(L.search({ nick: "dane", query: "peesh", limit: 3 }).text.split("\n").length === 4, "smaller limit honoured");
ok(/^1 matching line in the last|^1 matching line since/.test(L.search({ nick: "eve" }).text), "single match header");
ok(L.search({ nick: "nobody" }).text.startsWith("No matching lines in the log (since"), "no-match says how far back the log goes");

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

console.log("about: a spread of someone's real lines");
{
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "chanlog-about-"));
  let t2 = Date.UTC(2026, 10, 20, 20, 0, 0);
  const A = new ChannelLog({ dir: d2, logDays: 30, timeZone: "America/Anchorage", now: () => t2 });
  const s2 = (nick, text, dt = 600) => { t2 += dt * 1000; A.add({ chan: "#c", nick, text }); };
  s2("Zed", "I've been setting up a new mumble server for my friends");
  for (let i = 0; i < 100; i++) s2("Zed", i % 2 ? "p" : `talking about synth voice number ${i} and how it sounds at 48k`, 3600);
  s2("Zed", "lol"); s2("Zed", "wyw wyw wyw");
  s2("Zed", "I've been setting up a new mumble server for my friends");
  s2("bob", "morning zed, how's the mumble server going?");
  s2("Zed", "https://example.org/thing");
  const a = A.about({ nick: "zed" });
  ok(a.found && a.count === 105 && a.text.startsWith("Zed: 105 lines on "), "counts every line, names them as they wrote it");
  ok(a.text.includes("mumble server for my friends") && a.text.includes("number 98"), "spread reaches from the oldest real line to the newest");
  ok(!/> p$/m.test(a.text) && !a.text.includes("> lol") && !a.text.includes("wyw wyw"), "single letters, laughs and mashing left out");
  ok((a.text.match(/mumble server for my friends/g) ?? []).length === 1, "repeated lines shown once");
  ok(a.text.includes("https://example.org/thing"), "links count as real lines");
  ok(a.text.includes("What others said to or about them:\n") && a.text.includes("<bob> morning zed"), "what others said to them");
  ok(a.text.split("\n").filter((l) => l.startsWith("[")).length <= 70, "kept to a readable size");
  ok(!A.about({ nick: "nobody" }).found, "unknown nick");
  fs.rmSync(d2, { recursive: true });
}

console.log("links by meaning");
{
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "linkvec-"));
  const M = new ChannelLog({ dir: d2, logDays: 30, timeZone: "UTC", now: clock });
  M.add({ chan: "#c", nick: "amy", text: "look https://shop.example/focus40 neat" });
  M.add({ chan: "#c", nick: "bob", text: "recipe https://food.example/soup" });
  M.add({ chan: "#c", nick: "amy", text: "old one https://news.example/x" });
  M.setTitle("https://shop.example/focus40", "Focus 40 Blue hands-on");
  M.setTitle("https://food.example/soup", "Easy tomato soup");
  // fake embedder: dimension 0 = braille-ish, 1 = food-ish, 2 = other
  const vec = (s) => /braille|focus/i.test(s) ? [1, 0, 0.1] : /soup|food|recipe/i.test(s) ? [0, 1, 0.1] : [0, 0, 1];
  let calls = 0, up = true;
  const fetchImpl = async (_u, o) => { calls++; if (!up) throw new TypeError("fetch failed"); const b = JSON.parse(o.body); return { ok: true, json: async () => ({ embeddings: b.input.map(vec) }) }; };
  const V = new LinkVectors({ dir: d2, dims: 3, fetchImpl, now: clock });
  let r = await M.linksByMeaning({ ranker: V, query: "that braille display thing" });
  ok(r.text.startsWith("Best matches first:") && r.text.split("\n")[1].includes("focus40") && !r.text.includes("soup"), `finds the link by meaning, not words: ${r.text.split("\n")[1]}`);
  const c1 = calls;
  r = await M.linksByMeaning({ ranker: V, query: "recipe" });
  ok(r.text.split("\n")[1].includes("food.example") && calls === c1 + 1, "link vectors cached: only the question is embedded again");
  ok(JSON.parse(fs.readFileSync(path.join(d2, "link-vectors.json"), "utf8")).items["https://food.example/soup"], "vectors saved to disk");
  ok((await M.linksByMeaning({ ranker: V, query: "braille", nick: "bob" })).count === 0, "nick filter still applies");
  up = false;
  r = await M.linksByMeaning({ ranker: V, query: "soup" });
  ok(r.text.includes("food.example") && !r.text.startsWith("Best"), "embedding model down: plain word search");
  ok((await M.linksByMeaning({ query: "" })).count === 3, "no search words: newest first, as before");
  M.forgetNick("bob");
  V.prune(M.linkKeys());
  ok(!JSON.parse(fs.readFileSync(path.join(d2, "link-vectors.json"), "utf8")).items["https://food.example/soup"], "forgetting someone drops their links' vectors");
  M.setTitle("https://shop.example/focus40", "Focus 40 Blue, review");
  up = true; const c2 = calls;
  await M.linksByMeaning({ ranker: V, query: "x" });
  ok(calls === c2 + 2, "a link whose title changed is embedded again");
  M.add({ chan: "#c", nick: "amy", text: "https://shop.example/untitled" });
  let looked = [];
  r = await M.linksByMeaning({ ranker: V, query: "soup pot", lookupTitle: async (u) => { looked.push(u); return u.includes("untitled") ? "Big soup pot sale" : ""; } });
  ok(r.text.split("\n")[1]?.includes("untitled") && M.titleOf("https://shop.example/untitled") === "Big soup pot sale", "missing titles looked up, then searchable");
  const n1 = looked.length;
  await M.linksByMeaning({ ranker: V, query: "x", lookupTitle: async (u) => { looked.push(u); return ""; } });
  ok(looked.length === n1, "each link's title is looked up only once");
  fs.rmSync(d2, { recursive: true });
}

console.log("tells wait until someone is really around");
{
  const held = ["is away: dinner", "ACTION is away: sleeping", "/me is now away", "storm is away (reason: food)",
    "is back (gone 00:20:13)", "is back after 20 mins", "[away] lunch", "[auto-away]", "away: back soon", "afk",
    "AFK for a bit", "brb", "bbl", "I gots to afk for a bit. will bbl.", "gotta go", "ok gtg", "heading to bed",
    "I'm off to work", "going afk", "night all", "Good night everyone!", "gn", "later", "cya Sam", "bye all",
    "be right back", "stepping away for a sec", "I need to go now", "have to run, bye"];
  const deliver = ["back", "Back at the computer now.", "Back for a bit intermittently", "I'm back!",
    "back to flash next then?", "I got your back", "Later today I'll update it", "night shift sucks",
    "bye bye to my old keyboard, it finally died", "it takes my anxiety away", "Stay away from the intelegent sand.",
    "I hung out with him regularly a lot back in the day.", "robin welcome back, eh ol girl?", "Juniper: what did I miss?",
    "lol he probly wud too if he cud git away wif it", "the crunchwrap is long gone", "who's away right now?",
    "gotta love this keyboard", "I need to go buy milk tomorrow, remind me"];
  for (const x of held) ok(notReallyAround(x), `holds: ${JSON.stringify(x)}`);
  for (const x of deliver) ok(!notReallyAround(x), `delivers: ${JSON.stringify(x)}`);
}

console.log("catchup as a tabloid");
{
  const d3 = fs.mkdtempSync(path.join(os.tmpdir(), "chanlog-tab-"));
  let t3 = Date.UTC(2026, 10, 20, 20, 0, 0);
  const T = new ChannelLog({ dir: d3, logDays: 30, timeZone: "America/Anchorage", now: () => t3 });
  const s3 = (nick, text) => { t3 += 60_000; T.add({ chan: "#c", nick, text }); };
  s3("amy", "well shit, the fucking printer is on fire lol"); s3("bob", "haha no way"); s3("amy", "damn it, it really is"); s3("cy", "lmao");
  const tab = T.catchup({ nick: "dee", hours: 2, chan: "#c" }).text;
  ok(/trashy tabloid/.test(tab) && /BY THE NUMBERS: 4 lines \(most: amy 2, bob 1, cy 1\), 3 swears, 3 laughs/.test(tab) && /must be real/.test(tab), tab.slice(0, 200));
  const plain = T.catchup({ nick: "dee", hours: 2, chan: "#c", style: "plain" }).text;
  ok(!/tabloid/.test(plain) && /Summarize the conversations briefly/.test(plain), "plain on request");
  fs.rmSync(d3, { recursive: true });
}
fs.rmSync(dir, { recursive: true });
console.log(fails ? `${fails} FAILED` : "all chanlog tests passed");
process.exit(fails ? 1 : 0);
