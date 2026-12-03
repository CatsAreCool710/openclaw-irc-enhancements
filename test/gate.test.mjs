// Run with: node test/gate.test.mjs
import { IrcFollowupGate, sanitizeReply, DEFAULTS } from "../lib/gate.js";

const ALICE = "alice!alice@example.org";
const CAROL = "carol!carol@example.net";
const cfg = {
  nick: "Echo",
  ignoredNicks: ["spambot", "otherbot"],
  ownerMasks: [ALICE, CAROL],
  followupSeconds: 120,
  followupMax: 4,
  interruptSeconds: 30,
  aliases: { carol: ["Caro", "CaroCaro"], alice: ["Ally", "Al"] },
};
let fails = 0;
let t = 1_000_000;
const ok = (cond, label) => {
  console.log(`  ${cond ? "OK " : "BAD"} ${label}`);
  if (!cond) fails++;
};
const id = (nick) => (nick === "alice" ? ALICE : nick === "carol" ? CAROL : `${nick}!x@y`);
const send = (g, nick, text, dt = 1) => {
  t += dt * 1000;
  return g.inbound({ nick, senderId: id(nick), chan: "#c", text, now: t });
};
const reply = (g, text) => g.onReply({ chan: "#c", text, now: (t += 1000) });

console.log("mention rule (nick at the start or end of a line only)");
for (const [line, want] of [
  ["Echo: hi", true], ["echo, sup", true], ["hi Echo", true], ["thanks echo!", true],
  ["I like Echo's jokes", false], ["hey Echo, how are you?", false], ["Echo2: hi", false], ["what is echoish", false],
]) ok(send(new IrcFollowupGate(cfg), "bob", line).pass === want, `${JSON.stringify(line)} -> ${want ? "bot" : "not bot"}`);

console.log("ignore list");
let g = new IrcFollowupGate(cfg);
ok(!send(g, "spambot", "Echo: hi").pass, "ignored nick naming the bot is dropped");
ok(!send(g, "otherbot", "Echo hello").pass, "second ignored nick is dropped");
const gp = new IrcFollowupGate({ ...cfg, ignoredNicks: ["relay*", "/^spam\\d+$/", "bot?", "a.b"] });
ok(["relay123", "RELAY", "relay_"].every((n) => gp.isIgnored(n)), "glob relay* matches its variants, any case");
ok(!gp.isIgnored("rela") && !gp.isIgnored("xrelay"), "globs are anchored");
ok(gp.isIgnored("spam42") && !gp.isIgnored("spamx"), "/regex/ entries");
ok(gp.isIgnored("bots") && !gp.isIgnored("botss"), "? matches one character");
ok(gp.isIgnored("a.b") && !gp.isIgnored("axb"), "plain dots stay literal");
ok(!send(gp, "relay9", "Echo: hi").pass, "pattern-ignored nick dropped even when naming the bot");
ok(gp.ignoreList().join(",") === "a.b,relay*,/^spam\\d+$/,bot?", "ignore list reports patterns as written");

console.log("follow-up window and cap");
g = new IrcFollowupGate(cfg);
send(g, "alice", "Echo: hey");
reply(g, "Hey Ally.");
for (let i = 1; i <= 4; i++) {
  const d = send(g, "alice", `line ${i}`);
  ok(d.pass && d.followup, `follow-up ${i} passes`);
  reply(g, "ok Ally");
}
let d = send(g, "alice", "Hahahaha.");
ok(!d.pass && d.reason.startsWith("follow-up limit"), "5th line held: limit");
g.onSilence("alice");
ok(send(g, "alice", "one more").pass, "NO_REPLY gives a slot back");
send(g, "alice", "Echo: reset");
ok(send(g, "alice", "after reset").pass, "naming the bot resets the count");
g = new IrcFollowupGate(cfg);
send(g, "alice", "Echo: hey");
ok(!send(g, "alice", "late", 121).pass, "window expires after 120s");

console.log("interruption rule (when enabled): reactions and capped lines don't count");
g = new IrcFollowupGate(cfg);
send(g, "carol", "Echo: hi"); reply(g, "hey Caro");
send(g, "alice", "Echo: hi"); g.followup.get("alice").n = 4;
send(g, "alice", "Hahahaha.");
ok(send(g, "carol", "yay i'm special").pass, "carol's follow-up passes after alice's capped laugh");
g = new IrcFollowupGate(cfg); send(g, "carol", "Echo: hi"); reply(g, "hey Caro");
send(g, "dave", "lmao hahaha");
ok(send(g, "carol", "yay").pass, "a bystander's reaction doesn't block");
g = new IrcFollowupGate(cfg); send(g, "carol", "Echo: hi"); reply(g, "hey Caro");
send(g, "dave", "anyone seen my keys");
ok(!send(g, "carol", "yay").pass, "a bystander's real line blocks within 30s");
g = new IrcFollowupGate({ ...cfg, interruptSeconds: 0 }); send(g, "carol", "Echo: hi"); reply(g, "hey Caro");
send(g, "dave", "anyone seen my keys");
ok(send(g, "carol", "yay").pass, "interruptSeconds 0 turns the rule off");
ok(DEFAULTS.interruptSeconds === 0, "the rule is off by default");

console.log("address vs mention");
for (const [line, want] of [
  ["You seem to love Caro.", true], ["did carol get her coffee?", true], ["I think dave is funny", true],
  ["that's what Caro said", true], ["Lol that's funny. What's up dave", false], ["Caro, want tea?", false],
  ["hey caro you want tea", false], ["thanks dave", false], ["lol you're right, Caro", false], ["carol: lol", false],
]) {
  g = new IrcFollowupGate(cfg);
  send(g, "dave", "Echo: yo"); send(g, "carol", "Echo: hi");
  send(g, "alice", "Echo, hi"); reply(g, "Hey Ally.");
  ok(send(g, "alice", line).pass === want, `${JSON.stringify(line)} -> ${want ? "bot" : "them"}`);
}

console.log("sentence openers aren't nicks");
g = new IrcFollowupGate(cfg);
send(g, "carol", "hi all");
send(g, "dave", "Echo: what's a netsplit?");
reply(g, "When IRC servers lose touch with each other, dave.");
ok(send(g, "dave", "Wow, not bad :)").pass, "\"Wow, not bad\" is a follow-up, not addressed to someone called Wow");
ok(send(g, "dave", "Well, that was quick").pass, "\"Well,\" opener passes");
ok(send(g, "dave", "Note: it also does braille").pass, "\"Note:\" is an interjection, not a nick");
ok(!send(g, "dave", "carol, did you see that?").pass, "known nick with a comma is still addressed to them");
send(g, "dave", "Echo: one more thing"); // turning to carol closed his window; naming the bot reopens it
ok(!send(g, "dave", "zed: you around?").pass, "unknown nick with a colon still counts as addressed");

console.log("owner commands");
g = new IrcFollowupGate(cfg);
ok(send(g, "alice", "/new").pass, "owner's bare /new passes");
ok(!send(g, "bob", "/new").pass, "a stranger's /new is dropped");
reply(g, "New session started.");
ok(!send(g, "alice", "there you go, anyone can answer now").pass, "/new and its reply don't open a follow-up window");
send(g, "alice", "Echo: hi");
send(g, "alice", "/new");
ok(!send(g, "alice", "explaining to the channel").pass, "/new closes an already-open window");
ok(!new IrcFollowupGate(cfg).inbound({ nick: "alice", senderId: "alice!evil@elsewhere", chan: "#c", text: "/config", now: 1 }).pass,
  "the owner's nick from a different mask is dropped");

console.log("nick-aware window restart");
g = new IrcFollowupGate(cfg);
send(g, "alice", "Echo: hi"); send(g, "carol", "Echo: hi");
t += 100_000; reply(g, "Caro, you're a gem.");
ok(send(g, "carol", "aww", 30).pass, "carol's window restarted by her alias in the reply");
ok(!send(g, "alice", "me too", 1).pass, "alice's window was not restarted (expired)");

console.log("missed-line buffer");
g = new IrcFollowupGate(cfg);
send(g, "bob", "random chatter"); send(g, "spambot", "spam");
const m = g.takeMissed("#c");
ok(m.length === 1 && m[0].nick === "bob", "buffer holds bob's line, not the ignored nick's");
ok(g.takeMissed("#c").length === 0, "buffer clears after it is read");

console.log("no nick configured");
ok(new IrcFollowupGate({}).inbound({ nick: "bob", senderId: "bob!x@y", chan: "#c", text: "hello", now: 1 }).pass,
  "without a nick every line passes (fail open, logged)");

console.log("reply cleanup");
for (const [inp, want] of [
  ["Good night! 🌙✨", "Good night!"],
  ["[Mon 2026-12-01 08:58:51 AKST] Hey there", "Hey there"],
  ["[follow-up] sure thing", "sure thing"],
  ["**Bold** and *italic* and `code`", "Bold and italic and code"],
  ["- one\n- two", "one\ntwo"],
  ["Echo: hello", "hello"],
  ['{"name":"web_fetch","arguments":{"url":"x"}}', DEFAULTS.garbledReply],
  ["thinking...<channel|>real answer", "real answer"],
  ["2 * 3 = 6", "2 * 3 = 6"],
]) {
  const out = sanitizeReply(inp, { nick: "Echo" });
  ok(out === want, `${JSON.stringify(inp)} -> ${JSON.stringify(out)}`);
}

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
