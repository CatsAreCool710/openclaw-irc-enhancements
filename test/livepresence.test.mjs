// Presence from the bot's own connection, and who gets greeted when they join.
import { Presence } from "../lib/presence.js";
import { SelfOps } from "../lib/selfops.js";
import { feedPresence, isSplitQuit } from "../lib/livepresence.js";
import { Greeter, awayWords } from "../lib/greeter.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
// the same parser shape OpenClaw's IRC client hands over
function parse(raw) {
  let cur = raw, prefix;
  if (cur.startsWith(":")) { const i = cur.indexOf(" "); prefix = cur.slice(1, i); cur = cur.slice(i + 1); }
  const sp = cur.indexOf(" ");
  const command = sp < 0 ? cur : cur.slice(0, sp);
  cur = sp < 0 ? "" : cur.slice(sp + 1);
  const params = []; let trailing;
  while (cur) { cur = cur.trimStart(); if (cur.startsWith(":")) { trailing = cur.slice(1); break; } const i = cur.indexOf(" "); if (i < 0) { params.push(cur); break; } params.push(cur.slice(0, i)); cur = cur.slice(i + 1); }
  return { prefix, command, params, trailing };
}

let now = 1_000_000_000_000;
const P = new Presence({ now: () => now });
const S = new SelfOps();
const feed = (raw) => { const l = parse(raw); S.line(l, "Bot"); return feedPresence(P, l, "Bot", { prefixes: S.prefixes, modesOf: (c, n) => S.memberModes(c, n) }); };

feed(":Bot!b@h JOIN :#c");
feed(":srv 353 Bot = #c :@amy +sam Bot");
ok(P.isHere("#c", "amy") && P.isHere("#c", "sam") && P.isOp("#c", "amy") && !P.isOp("#c", "sam"), "the member list, with ops");
const j = feed(":dave!d@host.example JOIN #c");
ok(j?.kind === "join" && j.nick === "dave" && !j.self && P.isHere("#c", "dave"), "a join (channel as a plain word)");
ok(feed(":zed!z@h JOIN :#c")?.chan === "#c", "a join (channel as the trailing part)");
now += 60_000;
const pt = feed(":dave!d@host.example PART #c :off to bed");
ok(pt?.kind === "part" && !P.isHere("#c", "dave") && P.lastLeft("dave", "#c")?.detail === "off to bed", "a part, with its reason");
const q = feed(":sam!s@h QUIT :Ping timeout: 240 seconds");
ok(q?.kind === "quit" && !q.split && !P.isHere("#c", "sam") && P.lastLeft("sam")?.kind === "quit", "a quit");
ok(feed(":zed!z@h QUIT :irc.example.net hub.example.net")?.split === true && isSplitQuit("a.b c.d") && !isSplitQuit("Quit: bye"), "a netsplit quit is spotted");
const n = feed(":amy!a@h NICK :amy_away");
ok(n?.kind === "nick" && P.isHere("#c", "amy_away") && !P.isHere("#c", "amy") && P.isOp("#c", "amy_away"), "a nick change keeps their rank");
feed(":amy_away!a@h MODE #c -o amy_away");
ok(!P.isOp("#c", "amy_away"), "a mode change takes the rank away");
feed(":srv 332 Bot #c :fish and chips");
ok(P.topicOf("#c") === "fish and chips", "the topic");
const h = P.history("#c", { sinceMs: 3_600_000 });
ok(h.map((e) => e.kind).join(",") === "joined,joined,left,quit,quit,nick", "the comings and goings, in order: " + h.map((e) => e.kind).join(","));
ok(P.history("#c", { nick: "dave" }).length === 2, "just one person's");
feed(":srv 001 Bot :welcome");
ok(!P.isHere("#c", "amy_away"), "a reconnect forgets who's where");
ok(feedPresence(P, null, "Bot") === null && feedPresence(P, { command: "JOIN", params: [] }, "Bot") === null, "junk is ignored");

// ---- another copy of the plugin (tools) reads what the live copy saved ----
{
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pres-"));
  const live = new Presence({ file: path.join(dir, "p.json"), now: () => now });
  live.names("#c", [{ nick: "amy", modes: ["o"] }, { nick: "sam", modes: [] }]);
  live.join({ chan: "#c", nick: "dave" });
  live.save();
  const tool = new Presence({ file: path.join(dir, "p.json"), now: () => now });
  tool.refresh();
  ok(tool.here("#c").join(",") === "amy,sam,dave" && tool.isOp("#c", "amy") && tool.history("#c").length === 1, "a tool copy sees who's here and what happened");
  const g1 = new Greeter({ file: path.join(dir, "g.json"), now: () => now }), g2 = new Greeter({ file: path.join(dir, "g.json"), now: () => now });
  g2.setOn("amy", true, "amy");
  await new Promise((r) => setTimeout(r, 20));
  ok(g1.pref("amy")?.on === true, "greetings turned on in one copy are on in the other");
  ok(g1.channelOn("#c") === null, "a channel's greetings aren't switched until someone does");
  g2.setChannel("#c", true);
  await new Promise((r) => setTimeout(r, 20));
  ok(g1.channelOn("#C") === true, "switched on in one copy, on in the other");
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---- greeting ----
const H = 3_600_000;
const G = new Greeter({ now: () => now });
const decide = (o) => { G.joined(o.chan ?? "#c"); return G.decide({ chan: "#c", ...o }); };
let d = decide({ nick: "newbie" });
ok(!d.greet && /haven't asked/.test(d.why), "nobody is greeted until they ask");
ok(!decide({ nick: "amy", lastLeftAt: now - 9 * H }).greet, "not even after a long time away");
for (const x of ["amy", "zed", "newbie", "a5"]) G.setOn(x, true, x);
d = decide({ nick: "newbie" });
ok(d.greet && d.newcomer, "someone who asked and was never seen is welcomed");
now += 2 * 60_000; // past the burst window
d = decide({ nick: "amy", lastSaidAt: now - 30 * 60_000 });
ok(!d.greet && /little while/.test(d.why), "a quick reconnect isn't greeted");
d = decide({ nick: "amy", lastLeftAt: now - 5 * H, lastSaidAt: now - 6 * H });
ok(d.greet && !d.newcomer && awayWords(d.awayMs) === "5 hours", "back after 5 hours: greeted");
G.greetedNow("#c", "amy");
now += 2 * H;
ok(/recently/.test(decide({ nick: "amy", lastLeftAt: now - 5 * H }).why), "not greeted twice in 12 hours");
G.quit("zed", true);
ok(/netsplit/.test(decide({ nick: "zed", lastLeftAt: now - 9 * H }).why), "back from a netsplit: not greeted");
G.setOn("bob", true, "bob");
ok(G.pref("bob")?.on, "on when they ask");
G.setOn("bob", false, "bob");
ok(!G.pref("bob") && /haven't asked/.test(decide({ nick: "bob" }).why), "off again leaves nothing behind");
G.setNote("bob", "like a pirate", "bob");
ok(G.pref("bob")?.note === "like a pirate" && G.pref("bob")?.on, "a note on how they like it turns it on");
G.rename("bob", "bobby");
ok(G.pref("bobby")?.note === "like a pirate", "the note follows a nick change");
ok(G.pref("bob")?.note === "like a pirate", "and is still there when they come back under their usual nick");
ok(G.forgetNick("bobby") && !G.pref("bobby"), "forget me clears it");
now += 24 * H;
for (const x of ["a1", "a2", "a3", "a4"]) decide({ nick: x });
ok(/burst/.test(decide({ nick: "a5" }).why), "a burst of joins (a reconnect) isn't greeted");
ok(awayWords(3 * 24 * H) === "3 days" && awayWords(30 * 24 * H) === "4 weeks", "how long away, in words");

console.log(fails ? `${fails} FAILED` : "all live presence and greeting tests passed");
process.exit(fails ? 1 : 0);
