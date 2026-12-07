// Run with: node test/honchofeed.test.mjs
import { ChannelFeed, NOISE_PATTERNS, sessionIdFor, toRegex } from "../lib/honchofeed.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("noise patterns");
const noise = NOISE_PATTERNS.map(toRegex);
ok(noise.every(Boolean), "every pattern compiles");
const isNoise = (s) => noise.some((re) => re.test(s));
for (const s of ["p", "c", "ok", "lol", "LMAOOO", "hahaha", "xD", "yay!", "wyw wyw wyw", "and and and", "juniper p", "bot: ok", "  ...  "])
  ok(isNoise(s), `noise: ${JSON.stringify(s)}`);
for (const s of ["I set up a mumble server", "and and and and and I say her name when I pet my cat", "peesh is not your nickname",
  "it's camilles", "eloquence at 11k", "https://example.org/x", "no I'm not a menace"])
  ok(!isNoise(s), `kept: ${JSON.stringify(s)}`);

console.log("session ids");
ok(sessionIdFor("#chat-offtopic") === "irc-channel-chat-offtopic" && sessionIdFor("#Foo.Bar") === "irc-channel-foo_bar", "one session per channel, safe characters");

console.log("batching and sending");
const calls = [];
let failNext = 0;
const memory = {
  async ensureSession(id, peers) { if (failNext) { failNext--; throw new Error("down"); } calls.push(["session", id, peers]); },
  async addPeers(id, peers) { calls.push(["peers", id, peers]); },
  async addMessages(id, msgs) { calls.push(["messages", id, msgs]); },
};
const warns = [];
let F = new ChannelFeed({ memory, flushMs: 40, maxBatch: 3, log: { warn: (m) => warns.push(m) } });
ok(F.add({ chan: "#c", peerId: "irc-zed", nick: "Zed", text: "setting up a mumble server" }), "a real line is queued");
ok(!F.add({ chan: "#c", peerId: "irc-zed", nick: "Zed", text: "lol" }), "noise isn't");
ok(!F.add({ chan: "#c", peerId: "irc-zed", nick: "Zed", text: "`wordle" }), "game commands aren't");
ok(!F.add({ chan: "#c", peerId: "", nick: "Zed", text: "no peer, no send" }), "lines without a peer aren't");
await wait(80);
ok(calls[0]?.[0] === "session" && calls[0][1] === "irc-channel-c" && calls[0][2]["agent-main"]?.observe_others === true, "session made with the bot observing");
ok(calls[1]?.[0] === "peers" && calls[1][2]["irc-zed"]?.observe_me === true, "speaker added as observed");
const m = calls[2]?.[2]?.[0];
ok(calls[2]?.[0] === "messages" && m.peer_id === "irc-zed" && m.content === "setting up a mumble server" && m.metadata.nick === "Zed" && /^\d{4}-/.test(m.created_at), "line sent with peer, time and nick");
calls.length = 0;
F.add({ chan: "#c", peerId: "irc-zed", nick: "Zed", text: "another real line here" });
F.add({ chan: "#c", peerId: "irc-amy", nick: "Amy", text: "hello everyone, how are you" });
F.add({ chan: "#c", peerId: "irc-zed", nick: "Zed", text: "third real line, a full batch" });
await wait(10);
ok(calls.length === 2 && calls[0][0] === "peers" && Object.keys(calls[0][2]).join() === "irc-amy" && calls[1][2].length === 3, "a full batch goes at once; session and known peers not added again");

console.log("failures and forgetting");
calls.length = 0;
F = new ChannelFeed({ memory, flushMs: 30, maxBatch: 50, log: { warn: (m) => warns.push(m) } });
failNext = 1;
F.add({ chan: "#c", peerId: "irc-zed", nick: "Zed", text: "this one has to wait for Honcho" });
await wait(50);
ok(warns.some((w) => w.includes("failed")) && F.queue.length === 1, "Honcho down: the line waits and it's logged");
await wait(120);
ok(F.queue.length === 0 && calls.some((c) => c[0] === "messages"), "sent once Honcho is back");
F.add({ chan: "#c", peerId: "irc-zed", nick: "Zed", text: "forget this line please" });
F.add({ chan: "#c", peerId: "irc-amy", nick: "Amy", text: "but keep this one around" });
ok(F.drop(["irc-zed"]) === 1 && F.queue.length === 1 && F.queue[0].peerId === "irc-amy", "forgetting someone drops their waiting lines");
F.stop();
for (let i = 0; i < 1100; i++) F.queue.push({ chan: "#c", peerId: "p", text: "x" });
F.add({ chan: "#c", peerId: "irc-amy", nick: "Amy", text: "the newest line stays" });
ok(F.queue.length === 1000 && F.queue.at(-1).text === "the newest line stays", "the queue is capped, oldest dropped");
F.stop();

console.log(fails ? `\n${fails} FAILED` : "\nall honchofeed tests passed");
process.exit(fails ? 1 : 0);
