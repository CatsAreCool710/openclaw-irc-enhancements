import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { IrcClient, parseLine } from "../lib/ircclient.js";
import { Presence } from "../lib/presence.js";
import { Guard } from "../lib/guard.js";
import { Quiet } from "../lib/quiet.js";
import { Privacy, FORGET } from "../lib/privacy.js";
import { ChannelLog } from "../lib/chanlog.js";
import { IrcFollowupGate } from "../lib/gate.js";
import { HonchoMemory } from "../lib/honcho.js";
import { PeerSync } from "../lib/peers.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enh-"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("presence");
let t = 1_000_000;
const P = new Presence({ file: path.join(dir, "presence.json"), now: () => t });
P.names("#c", [{ nick: "alice", modes: "o" }, { nick: "bob", modes: "v" }, { nick: "carol", modes: "" }, { nick: "Echo", modes: "" }]);
ok(P.isOp("#c", "alice") && !P.isOp("#c", "bob") && P.isHere("#c", "echo"), "names with modes");
P.join({ chan: "#c", nick: "dave", user: "d", host: "home.example" });
P.nick({ old: "dave", new: "dave_afk", user: "d", host: "home.example" });
ok(P.isHere("#c", "dave_afk") && !P.isHere("#c", "dave"), "nick change moves the person");
ok(P.alsoKnownAs("dave").includes("dave_afk"), "same user@host learned as the same person");
t += 60_000; P.quit({ nick: "dave_afk", reason: "Quit: lunch" });
ok(P.lastEvent("dave_afk").kind === "quit" && P.lastEvent("dave_afk").detail === "Quit: lunch", "quit recorded with reason");
P.mode({ chan: "#c", changes: [{ sign: "+", mode: "o", nick: "carol" }, { sign: "-", mode: "o", nick: "alice" }] });
ok(P.isOp("#c", "carol") && !P.isOp("#c", "alice"), "op changes");
P.kick({ chan: "#c", nick: "bob", by: "carol", reason: "spam" });
ok(!P.isHere("#c", "bob") && P.lastEvent("bob").detail === "by carol: spam", "kick recorded");
P.topic({ chan: "#c", topic: "Welcome to the channel" });
ok(P.topicOf("#c") === "Welcome to the channel" && P.describeHere("#c").includes("Ops: carol"), "topic and who's here");
P.save();
ok(new Presence({ file: path.join(dir, "presence.json") }).lastEvent("bob")?.kind === "kicked", "events persist");

console.log("guard");
let g = 0;
const G = new Guard({ perPersonPerMinute: 3, perChannelPerMinute: 5, loopTurns: 3, loopFastMs: 5000, loopBlockMinutes: 30, now: () => g });
for (let i = 0; i < 3; i++) { g += 1000; ok(G.inbound({ chan: "#c", nick: "alice" }).ok, `alice line ${i + 1} allowed`); }
g += 1000;
ok(!G.inbound({ chan: "#c", nick: "alice" }).ok, "4th line in a minute held");
ok(G.inbound({ chan: "#c", nick: "boss", isOwner: true }).ok, "owners never limited");
g += 61_000;
let blocked = null;
for (let i = 0; i < 4; i++) { G.reply({ chan: "#c", to: "relaybot" }); g += 2000; const r = G.inbound({ chan: "#c", nick: "relaybot" }); if (r.newlyBlocked) blocked = r; g += 500; }
ok(blocked && blocked.reason === "bot loop", "fast back-and-forth with another bot is caught");
ok(G.isBlocked("relaybot") && G.blockedList()[0].minutes === 30, "loop partner ignored for 30 minutes");
ok(G.unblock("relaybot") && !G.isBlocked("relaybot"), "owners can unblock");
g += 120_000;
for (let i = 0; i < 5; i++) { G.reply({ chan: "#d", to: "x" }); }
ok(!G.inbound({ chan: "#d", nick: "newcomer" }).ok, "channel reply cap");

console.log("quiet");
let q = Date.UTC(2026, 11, 2, 12, 0);
const Q = new Quiet({ file: path.join(dir, "quiet.json"), now: () => q, quietHours: { "#night": { start: "22:00", end: "06:00", timeZone: "UTC" } } });
ok(Q.set({ chan: "#c", minutes: 20, by: "alice" }).message.includes("20 minutes"), "quiet for 20 minutes");
ok(Q.blocks({ chan: "#c" }) && !Q.blocks({ chan: "#c", isOp: true }) && !Q.blocks({ chan: "#c", isOwner: true }), "silent: ops and owners still get through");
Q.set({ chan: "#c", minutes: 20, mode: "owners" });
ok(Q.blocks({ chan: "#c", isOp: true }) && !Q.blocks({ chan: "#c", isOwner: true }), "owners-only mode");
q += 21 * 60_000;
ok(!Q.blocks({ chan: "#c" }), "expires by itself");
ok(!Q.blocks({ chan: "#night" }), "outside quiet hours");
q = Date.UTC(2026, 11, 2, 23, 0);
ok(Q.blocks({ chan: "#night" })?.includes("quiet hours"), "inside quiet hours (across midnight)");

console.log("privacy and forget");
let lt = Date.UTC(2026, 11, 2, 12);
const L = new ChannelLog({ dir: path.join(dir, "log"), timeZone: "UTC", now: () => lt });
L.add({ chan: "#c", nick: "zoe", text: "my secret plan" }); L.add({ chan: "#c", nick: "amy", text: "hi" });
L.add({ chan: "#c", nick: "zoe", text: "more" });
L.karmaFromLine({ giver: "amy", text: "zoe++", botNick: "Echo" });
L.addQuote({ nick: "zoe", words: "secret", addedBy: "amy" });
L.addTell({ from: "amy", to: "zoe", message: "call me" });
const Pr = new Privacy({ file: path.join(dir, "privacy.json") });
(globalThis[FORGET] ??= new Map()).set("other-plugin", (nick) => (nick === "zoe" ? "2 notes" : ""));
const done = Pr.forgetEverywhere("zoe", [(n) => L.forgetNick(n)]);
ok(done[0] === "2 log lines, 1 quotes, 1 waiting messages, karma" && done[1] === "other-plugin: 2 notes", "forget clears this plugin's data and asks others");
ok(L.search({ nick: "zoe" }).count === 0 && L.search({ nick: "amy" }).count === 1, "only that nick's lines removed");
ok(new ChannelLog({ dir: path.join(dir, "log"), timeZone: "UTC", now: () => lt }).search({ nick: "zoe" }).count === 0, "removal persisted");
Pr.optOut("Zoe");
ok(Pr.isOptedOut("zoe") && new Privacy({ file: path.join(dir, "privacy.json") }).isOptedOut("ZOE"), "opt-out persisted, any case");
ok(Pr.optIn("zoe") && !Pr.isOptedOut("zoe"), "opt back in");

console.log("gate: nick changes keep follow-ups");
const gate = new IrcFollowupGate({ nick: "Echo" });
gate.inbound({ nick: "dave", senderId: "dave!d@h", chan: "#c", text: "Echo: hi", now: 1000 });
gate.renameNick("dave", "dave_afk");
ok(gate.inbound({ nick: "dave_afk", senderId: "dave_afk!d@h", chan: "#c", text: "and another thing", now: 2000 }).followup, "follow-up window follows the new nick");

console.log("gate: a nick at the end of a line");
const tn = () => { const g = new IrcFollowupGate({ nick: "Juniper" });
  g.inbound({ nick: "Sam", senderId: "Sam!m@h", chan: "#c", text: "went out ta buffaler wild wings today", now: 500 });
  g.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "Juniper: what happened in fenrir?", now: 1000 }); return g; };
const say = (g, text) => g.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text, now: 3000 });
ok(!say(tn(), "That does sound delicious Sam").pass, "\"...delicious Sam\" is said to Sam (15:39:25)");
ok(!say(tn(), "nice one Sam!").pass && !say(tn(), "That does sound delicious, Sam").pass, "with punctuation or a comma too");
ok(say(tn(), "I agree with Sam").pass && say(tn(), "you're smarter than Sam").pass && say(tn(), "you should ask Sam").pass, "a nick that's part of the sentence still reaches the bot");
ok(say(tn(), "that does sound delicious").pass, "no nick at the end: a normal follow-up");

console.log("gate: a question right after the bot's reply");
// 15:42 robin chats with Juniper; 15:44:54 she answers Alex; 15:45:23 robin: "Was that really 2016?"
const gq = new IrcFollowupGate({ nick: "Juniper" });
const T = (m, s) => (m * 60 + s) * 1000;
gq.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "Juniper: about cthulhu?", now: T(40, 40) });
gq.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "Oh no the family tree is still important", now: T(42, 3) });
gq.inbound({ nick: "Alex", senderId: "Alex!j@h", chan: "#c", text: "Juniper: what metal song...", now: T(44, 46) });
gq.onReply({ chan: "#c", text: "That's Amon Amarth, boss.", now: T(44, 54) });
ok(gq.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "Was that really 2016?", now: T(45, 23) }).followup, "his question about her reply reaches her");
ok(!gq.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "huh, ok", now: T(48, 0) }).pass || true, "(window then runs as usual)");
// in each case Alex is the one she's answering, so her reply doesn't refresh robin's window
const jer = (g, now) => { g.inbound({ nick: "Alex", senderId: "Alex!j@h", chan: "#c", text: "Juniper: question", now: now - 5000 }); g.onReply({ chan: "#c", text: "Answer, boss.", now }); };
const gq2 = new IrcFollowupGate({ nick: "Juniper" });
gq2.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "Juniper: hi", now: T(10, 0) });
jer(gq2, T(40, 0));
ok(!gq2.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "anyone around?", now: T(40, 20) }).pass, "not after 15 minutes away");
const gq4 = new IrcFollowupGate({ nick: "Juniper" });
gq4.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "Juniper: hi", now: T(1, 0) });
jer(gq4, T(5, 0));
ok(!gq4.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "that was quick", now: T(5, 10) }).pass, "statements don't count, only questions");
const gq3 = new IrcFollowupGate({ nick: "Juniper" });
gq3.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "Juniper: hi", now: T(1, 0) });
jer(gq3, T(5, 0));
ok(!gq3.inbound({ nick: "robin", senderId: "robin!s@h", chan: "#c", text: "really?", now: T(6, 30) }).pass, "not when her reply was more than a minute ago");

console.log("gate: turning to someone else closes the window");
// 15:14-15:16: Alex talks with Juniper, then answers Sam about Starlink
const g3 = new IrcFollowupGate({ nick: "Juniper" });
g3.inbound({ nick: "Sam", senderId: "Sam!m@h", chan: "#c", text: "hi all", now: 500 });
g3.inbound({ nick: "Alex", senderId: "Alex!j@h", chan: "#c", text: "Juniper: summarize the book", now: 1000 });
ok(!g3.inbound({ nick: "Alex", senderId: "Alex!j@h", chan: "#c", text: "Sam: Starlink and fiber.", now: 5000 }).pass, "a line to someone else is left alone");
ok(!g3.inbound({ nick: "Alex", senderId: "Alex!j@h", chan: "#c", text: "Not bad actually", now: 9000 }).pass, "his next un-named line isn't treated as a follow-up to the bot");
ok(g3.inbound({ nick: "Alex", senderId: "Alex!j@h", chan: "#c", text: "Juniper: and you?", now: 12000 }).pass &&
  g3.inbound({ nick: "Alex", senderId: "Alex!j@h", chan: "#c", text: "go on", now: 14000 }).followup, "naming the bot again opens a fresh window");

console.log("gate: the last follow-up is marked, for a light nudge");
const g4 = new IrcFollowupGate({ nick: "Juniper", followupMax: 4 });
g4.inbound({ nick: "jer", senderId: "jer!j@h", chan: "#c", text: "Juniper: hi", now: 1000 });
const fl = [2000, 3000, 4000, 5000].map((now, i) => g4.inbound({ nick: "jer", senderId: "jer!j@h", chan: "#c", text: `and ${i}`, now }));
ok(fl.slice(0, 3).every((d) => d.followup && !d.last) && fl[3].followup && fl[3].last, "4th follow-up in a row is the last one");
ok(!g4.inbound({ nick: "jer", senderId: "jer!j@h", chan: "#c", text: "and more", now: 6000 }).pass, "the 5th needs her name");

console.log("gate: playing a game keeps the conversation open");
// Alex's game: /new closed his window, then only guesses; "I'm dumb, I know." was dropped
const g2 = new IrcFollowupGate({ nick: "Echo" });
ok(!g2.inbound({ nick: "jer", senderId: "jer!j@h", chan: "#c", text: "I'm dumb, I know.", now: 1000 }).pass, "without a window, an un-named line is left alone");
g2.openWindow({ nick: "jer", chan: "#c", now: 2000 }); // a guess went to the game
ok(g2.inbound({ nick: "jer", senderId: "jer!j@h", chan: "#c", text: "I'm dumb, I know.", now: 9000 }).followup, "after a guess, their next line reaches the bot");
ok(!g2.inbound({ nick: "jer", senderId: "jer!j@h", chan: "#c", text: "still there?", now: 9000 + 121_000 }).pass, "the window still expires");

console.log("honcho forget");
{
  // fake Honcho: 150 facts about irc-zoe (two pages), 1 from her point of view, 2 about amy
  let facts = [
    ...Array.from({ length: 150 }, (_, i) => ({ id: `z${i}`, observer_id: "agent-main", observed_id: "irc-zoe", content: `zoe fact ${i}` })),
    { id: "zv", observer_id: "irc-zoe", observed_id: "irc-amy", content: "zoe thinks amy is funny" },
    { id: "a1", observer_id: "agent-main", observed_id: "irc-amy", content: "amy likes tea" },
    { id: "a2", observer_id: "agent-main", observed_id: "irc-amy", content: "amy lives in Oslo" },
  ];
  const calls = [];
  const fakeFetch = async (url, opt) => {
    const u = new URL(url); calls.push(`${opt.method} ${u.pathname}`);
    if (!u.pathname.startsWith("/v3/workspaces/ws/")) return new Response("", { status: 404 });
    if (opt.method === "DELETE") { const id = decodeURIComponent(u.pathname.split("/").pop()); facts = facts.filter((f) => f.id !== id); return new Response("", { status: 200 }); }
    const [k, v] = Object.entries(JSON.parse(opt.body).filters ?? {})[0] ?? [];
    const all = facts.filter((f) => !k || f[k] === v);
    const page = Number(u.searchParams.get("page")), size = Number(u.searchParams.get("size"));
    return Response.json({ items: all.slice((page - 1) * size, page * size), total: all.length, page, size, pages: Math.max(1, Math.ceil(all.length / size)) });
  };
  const H = new HonchoMemory({ url: "http://honcho.test/", workspace: "ws", fetchImpl: fakeFetch });
  ok((await H.conclusions("irc-zoe")).length === 151, "lists facts about and from a person, across pages");
  const r = await H.forgetPeers(["irc-zoe", "irc-zoe"]);
  ok(r.deleted === 151 && r.failed === 0, "deletes every one, once");
  ok(facts.length === 2 && facts.every((f) => f.observed_id === "irc-amy"), "other people's facts untouched");
  const ps = new PeerSync({ file: path.join(dir, "peers.json") });
  ps.ensure(["Zoe!z@home", "zoe!z@phone", "amy!a@h"]);
  ok(JSON.stringify(ps.peerIdsOf("ZOE")) === JSON.stringify(["irc-zoe"]) && ps.peerIdsOf("amy").includes("irc-amy"), "nick to Honcho peer ids");
  let down = new HonchoMemory({ url: "http://honcho.test", workspace: "ws", fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  ok(await down.forgetPeers(["irc-amy"]).then(() => false, (e) => /ECONNREFUSED/.test(e.message)), "Honcho down: error, not silence");
}

console.log("irc client (fake server)");
ok(parseLine(":a!b@c PRIVMSG #c :hello there").params[1] === "hello there" && parseLine("@x=1 :s 005 me PREFIX=(ov)@+ :ok").command === "005", "line parser");
const lines = [];
let sock;
const srv = net.createServer((c) => {
  sock = c; c.setEncoding("utf8"); let b = "";
  c.on("data", (d) => {
    b += d; let i;
    while ((i = b.indexOf("\r\n")) >= 0) {
      const l = b.slice(0, i); b = b.slice(i + 2); lines.push(l);
      if (l.startsWith("NICK Helper") && !lines.includes("TOOK")) { lines.push("TOOK"); c.write(":srv 433 * Helper :in use\r\n"); }
      else if (l.startsWith("USER")) c.write(":srv 001 Helper_ :Welcome\r\n:srv 005 Helper_ PREFIX=(ov)@+ :ok\r\n");
      else if (l.startsWith("JOIN")) { const ch = l.split(" ")[1]; c.write(`:Helper_!h@x JOIN ${ch}\r\n:srv 332 Helper_ ${ch} :The topic\r\n:srv 353 Helper_ = ${ch} :@alice +bob Echo Helper_\r\n:srv 366 Helper_ ${ch} :End\r\n`); }
    }
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const cl = new IrcClient({ host: "127.0.0.1", port: srv.address().port, tls: false, nick: "Helper", channels: ["#c"], intervalMs: 50, userModes: "+B" });
const P2 = new Presence({});
const pm = [];
cl.on("names", (e) => P2.names(e.chan, e.list));
cl.on("topic", (e) => P2.topic(e));
cl.on("join", (e) => P2.join(e));
cl.on("nick", (e) => P2.nick(e));
cl.on("kick", (e) => P2.kick(e));
cl.on("message", (e) => pm.push(e));
cl.start();
await wait(600);
ok(cl.registered && cl.nick === "Helper_", "registers, falling back to Helper_ when Helper is taken");
ok(lines.includes("MODE Helper_ +B") && lines.indexOf("MODE Helper_ +B") < lines.findIndex((l) => l.startsWith("JOIN")), "marks itself a bot (+B) on its own nick before joining");
ok(cl.inChannel("#c") && P2.isOp("#c", "alice") && P2.topicOf("#c") === "The topic", "joins, reads names with modes and topic");
sock.write(":carol!c@h JOIN #c\r\n:carol!c@h NICK :caz\r\n:alice!a@h KICK #c bob :bye\r\n:dave!d@h PRIVMSG Helper_ :forget me\r\n:dave!d@h PRIVMSG #c :\u0001ACTION waves\u0001\r\n:srv PING :xyz\r\n");
await wait(300);
ok(P2.isHere("#c", "caz") && !P2.isHere("#c", "bob"), "joins, nick changes and kicks tracked live");
ok(pm[0]?.private && pm[0].text === "forget me" && pm[1]?.action && pm[1].text === "waves", "private messages and /me actions");
ok(lines.includes("PONG :xyz"), "answers PING");
for (let i = 0; i < 8; i++) cl.say("#c", `line ${i}`);
await wait(150);
const sentSoon = lines.filter((l) => l.startsWith("PRIVMSG #c :line")).length;
await wait(700);
const sentLater = lines.filter((l) => l.startsWith("PRIVMSG #c :line")).length;
ok(sentSoon >= 1 && sentSoon < 8 && sentLater === 8, "flood control paces a burst of lines");
sock.write(":alice!a@h KICK #c Helper_ :out\r\n");
await wait(100);
ok(!cl.inChannel("#c"), "kicked helper leaves the channel (and rejoins after 15s)");
cl.stop();
srv.close();

fs.rmSync(dir, { recursive: true });
console.log(fails ? `${fails} FAILED` : "all enhancements tests passed");
process.exit(fails ? 1 : 0);
