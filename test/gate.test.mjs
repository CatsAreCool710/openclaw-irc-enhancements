// Run with: node test/gate.test.mjs
import { IrcFollowupGate, sanitizeReply, stripNameNudge, DEFAULTS } from "../lib/gate.js";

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
  ["I like Echo's jokes", false], ["hey Echo, how are you?", true], ["ok Echo tell me a joke", true], ["ok Echo is down again", false], ["lol Echo again", false], ["Echo2: hi", false], ["what is echoish", false],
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
g.onSilence("alice", "#c");
ok(send(g, "alice", "one more").pass, "NO_REPLY gives a slot back");
send(g, "alice", "Echo: reset");
ok(send(g, "alice", "after reset").pass, "naming the bot resets the count");
ok(send(g, "zoe", "transcribe that one, Echo https://www.youtube.com/watch?v=abc").pass, "name just before a link at the end is addressing");
ok(!send(g, "yan", "I told Echo about https://example.com/x yesterday").pass, "name mid-sentence still isn't");
g = new IrcFollowupGate(cfg);
send(g, "alice", "Echo: hey");
ok(!send(g, "alice", "late", 121).pass, "window expires after 120s");

console.log("interruption rule (when enabled): reactions and capped lines don't count");
g = new IrcFollowupGate(cfg);
send(g, "carol", "Echo: hi"); reply(g, "hey Caro");
send(g, "alice", "Echo: hi"); g.followup.get("#c\u0000alice").n = 4;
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
g = new IrcFollowupGate({ ...cfg, interruptSeconds: 60 }); send(g, "carol", "Echo: hi"); send(g, "dave", "my watch can't run Go code"); reply(g, "hey Caro");
ok(send(g, "carol", "glad it works").pass, "somebody speaking while the bot was typing is no interruption");
send(g, "dave", "the rewrite took less time than the first version"); 
ok(!send(g, "carol", "well it would, the first version had the logic sorted").pass, "answering the person who just spoke isn't talking to the bot");
send(g, "dave", "it runs on the watch too"); ok(send(g, "carol", "no way Echo I totally did").pass, "a line with the bot's name in it still gets through");
ok(g.isHush("no Echo shoosh"), "'no <bot> shoosh' is a hush");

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
send(g, "Bob", "Mixed case nick");
ok(g.takeMissed("#c")[0]?.nick === "Bob", "buffer keeps the nick as written");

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

console.log("stripNameNudge");
for (const [inp, text, nudge] of [
  ["Ha, guilty as charged. That's the good part. Holler my name if you want to keep going.", "Ha, guilty as charged. That's the good part.", "Holler my name if you want to keep going."],
  ["Six hours of nap is a cat's full-time job. Say my name if you want to keep chatting, danestange.", "Six hours of nap is a cat's full-time job.", "Say my name if you want to keep chatting, danestange."],
  ["Sure thing. You can use my name anytime!", "Sure thing.", "You can use my name anytime!"],
  ["My name is Juniper, and I live on Stormux.", "My name is Juniper, and I live on Stormux.", ""],
  ["Say my name if you want to keep chatting.", "Say my name if you want to keep chatting.", ""],
  ["That's it. Just tag the bot.", "That's it. Just tag the bot.", ""],
  ["Search done. Nobody used my name in the logs today.", "Search done. Nobody used my name in the logs today.", ""],
]) {
  const r = stripNameNudge(inp);
  ok(r.text === text && r.nudge === nudge, `nudge: ${JSON.stringify(inp)} -> ${JSON.stringify(r)}`);
}

console.log("hush");
{
  const g = new IrcFollowupGate(cfg);
  for (const [line, want] of [
    ["hush", true], ["Echo: stfu", true], ["echo shoosh", true], ["stfu echo", true], ["ok shut up please", true], ["shhh", true],
    ["Echo, be quiet!", true], ["zip it bot", true], ["Echo: stop talking", true], ["hush lol", true],
    ["be quiet for an hour", false], ["don't shush me", false], ["Echo: shut up and tell me the weather", false], ["quiet day today", false],
    ["Echo: what does stfu mean?", false], ["", false],
    // the hush as the last sentence or clause (from the logs)
    ["I wish. I'm done now. Hush.", true], ["Thanks, now hush.", true], ["I know, now hush.", true], ["Echo: Hush now.", true],
    ["Thanks, hush now. Good night Echo.", false], ["Hush, I'm talking to storm about the server", false],
    ["I told him to hush.", false], ["wait, stop and think about it", false], ["why should I hush?", false],
  ]) ok(g.isHush(line) === want, `isHush ${JSON.stringify(line)} -> ${want}`);

  // the 4 December log: Jerry (owner) asks, Dane joins in, Jerry says hush, Dane keeps going
  send(g, "alice", "Echo: has bob been excited about his server?");
  reply(g, "Sounds like it, alice.");
  send(g, "dane", "Echo: wait, the server is only 4 inches?");
  reply(g, "Not quite, dane: 4U is about 7 inches.");
  const h = send(g, "alice", "hush");
  ok(!h.pass && h.hush && h.owner, "owner's bare 'hush' right after a reply: no turn, marked as an owner hush");
  ok(g.dropReply("#c", t + 2000), "a reply already on its way in the next seconds is dropped");
  const d1 = send(g, "dane", "so wait");
  ok(!d1.pass && /hushed/.test(d1.reason), "dane's follow-up no longer reaches the bot");
  ok(!send(g, "dane", "what does it feel like when you pet it?").pass, "nor his next question");
  const named = send(g, "dane", "Echo: what's 4U in inches?");
  ok(named.pass && named.direct, "naming the bot still works while hushed");
  ok(!g.dropReply("#c", t + 1000), "and its answer isn't dropped");
  reply(g, "About 7 inches, dane.");
  ok(!send(g, "dane", "cool thanks").pass, "but no follow-up window during the hush");
  const s = send(g, "dane", "Echo shoosh");
  ok(!s.pass && s.hush && !s.owner, "a non-owner's 'Echo shoosh': no turn");
  ok(!send(g, "dane", "its so weird how she shushes", 5).pass, "and it doesn't open a window for him");
  t += 11 * 60_000;
  ok(!g.isHushed("#c", t), "the hush ends after hushMinutes");
  send(g, "alice", "Echo: you can talk again");
  reply(g, "Thanks, alice.");
  ok(send(g, "alice", "how's the tent?").pass, "follow-ups work again afterwards");
  const g2 = new IrcFollowupGate(cfg);
  send(g2, "alice", "Echo: hi"); reply(g2, "hi alice");
  send(g2, "alice", "stfu"); ok(g2.isHushed("#c", t), "owner hushed");
  ok(send(g2, "alice", "Echo: never mind, come back").pass && !g2.isHushed("#c", t), "the owner naming the bot again ends the hush");
  const g3 = new IrcFollowupGate(cfg);
  t += 10 * 60_000;
  ok(!send(g3, "dane", "hush").hush, "'hush' long after the bot spoke, to nobody in particular, isn't for the bot");
}

{
  const q = new IrcFollowupGate({ nick: "Juniper", ignoredNicks: ["Dubbo*", "asterisk", "Espresso"] });
  q.peopleIn = () => ["Juniper", "dave", "Quietbob", "Dubbo"];
  let t = 1_000_000; const line = (text) => { t += 1000; q.inbound({ nick: "dave", senderId: "dave!d@h", chan: "#q", text: "Juniper: hi", now: t }); return q.inbound({ nick: "dave", senderId: "dave!d@h", chan: "#q", text, now: t + 500 }); };
  for (const s of ["What's the latest anyway Dubbo", "thanks dubbo, that helps, dubbo", "Lol. Earth to Dubbo", "Dubbo what time is it?", "nice one Quietbob!", "dubbo: hello"]) ok(!line(s).pass, `for a quiet or ignored nick: ${s}`);
  for (const s of ["I need an espresso", "I installed asterisk", "what do you think about Dubbo", "I need an Espresso", "is that the latest?", "did Dubbo say that?"]) ok(line(s).pass, `still a follow-up: ${s}`);
}
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
