// Second audit: shared files, nick changes and privacy, reminders, links, quiet mode.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IrcFollowupGate, isSlash, sanitizeReply } from "../lib/gate.js";
import { Privacy } from "../lib/privacy.js";
import { Quiet } from "../lib/quiet.js";
import { Reminders, reminderLine } from "../lib/reminders.js";
import { ChannelLog, linkKey, urlsIn } from "../lib/chanlog.js";
import { Presence } from "../lib/presence.js";
import { validZone } from "../lib/zones.js";
import { PeerSync } from "../lib/peers.js";
let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit2-"));
const f = (n) => path.join(dir, n);

console.log("commands");
ok(isSlash("/new") && isSlash(" /stop now") && !isSlash("/home/dave is full") && !isSlash("/ hi") && !isSlash("/2 cents"), "only a real /command counts as one");

console.log("two copies of the plugin share the files");
const a = new Privacy({ file: f("p.json") }), b = new Privacy({ file: f("p.json") });
a.optOut("ann"); b.optOut("bea"); 
ok(a.isOptedOut("bea") && b.isOptedOut("ann"), "neither opt-out is lost");
const L1 = new ChannelLog({ dir: f("log"), timeZone: "UTC" }), L2 = new ChannelLog({ dir: f("log"), timeZone: "UTC" });
L1.addTell({ from: "ann", to: "bob", message: "one" }); L2.addTell({ from: "cat", to: "bob", message: "two" });
ok(L1.takeTells("bob").length === 2 && !L2.hasTells("bob"), "messages left through either copy arrive, once");
const q1 = new Quiet({ file: f("q.json") }), q2 = new Quiet({ file: f("q.json") });
q1.set({ chan: "#c", minutes: 5 });
ok(q2.blocks({ chan: "#c" }) && q2.clear("#c") && !q1.blocks({ chan: "#c" }), "quiet mode set in one is seen in the other");
const qh = new Quiet({ quietHours: { "#c": { start: "00:00", end: "23:59", timeZone: "UTC" } }, now: () => Date.UTC(2026, 0, 5, 12) });
ok(/scheduled quiet hours/.test(qh.clear("#c").message), "says when it's the schedule that's quiet");

console.log("nick changes");
a.rename("ann", "ann_away");
ok(a.isOptedOut("ann_away") && !JSON.parse(fs.readFileSync(f("p.json"), "utf8")).ann_away, "an opted-out person stays left out on a new nick, without saving it");
a.gone("ann_away"); ok(!a.isOptedOut("ann_away"), "until they leave");
a.rename("ann", "boss", (n) => n === "boss"); ok(!a.isOptedOut("boss"), "never onto a nick that's someone else's");
a.rename("ann", "ann2"); a.optIn("ann2"); ok(!a.isOptedOut("ann") && !a.isOptedOut("ann2"), "opting back in works from either nick");
const g = new IrcFollowupGate({ nick: "Echo", followupSeconds: 120, followupMax: 4, bufferLines: 5 });
g.inbound({ nick: "ann", senderId: "ann!x@y", chan: "#a", text: "Echo: hi", now: 1000 });
ok(!g.inbound({ nick: "ann", senderId: "ann!x@y", chan: "#b", text: "anyone about", now: 2000 }).pass, "a conversation in one channel doesn't open another");
g.renameNick("ann", "Ann"); ok(g.inbound({ nick: "Ann", senderId: "ann!x@y", chan: "#a", text: "so yeah", now: 3000 }).pass, "a change of case keeps the conversation");
g.forgetNick("ann"); ok(!g.takeMissed("#b").length, "forgetting someone drops their waiting lines");
ok(!g.isHush("how's the channel today, quiet?"), "a question isn't an order to hush");

console.log("reminders");
let now = Date.UTC(2026, 5, 1, 12), sent = [];
const R = new Reminders({ file: f("r.json"), now: () => now, defaultZone: "UTC", send: async (m) => { if (m[0].to === "#bad") throw new Error("no such channel"); sent.push(...m); } });
R.items = [{ id: "1", from: "ann", to: "ann", what: "tea", at: now, dest: "#bad" }, { id: "2", from: "bob", to: "bob", what: "cake", at: now, dest: "#ok" }];
fs.writeFileSync(f("r.json"), JSON.stringify(R.items)); await R.tick();
ok(sent.length === 1 && sent[0].text.includes("cake"), "one bad place doesn't hold up the others");
for (let i = 0; i < 8; i++) { now += 6 * 60_000; await R.tick(); }
ok(!R.items.find((x) => x.id === "1")?.failed && R.items.find((x) => x.id === "1")?.tries > 5, "still trying after five misses");
ok(reminderLine({ line: "samples are ready", to: "sam", dest: "#c", at: now }, now).startsWith("sam: "), "a word that starts with their nick isn't their nick");

console.log("small things");
ok(sanitizeReply("2**3 is 8 and 2**4 is 16", { nick: "Echo" }).includes("2**3"), "powers survive");
ok(sanitizeReply("that is **very** good", { nick: "Echo" }) === "that is very good", "bold markers still go");
ok(linkKey("https://bit.ly/3AbC") !== linkKey("https://bit.ly/3aBc") && linkKey("HTTPS://Example.com/x/") === linkKey("https://example.com/x") && linkKey("https://a.b/#/room") !== linkKey("https://a.b/#/other"), "different links stay different");
ok(urlsIn("(see https://en.wikipedia.org/wiki/Mercury_(planet))")[0].endsWith("Mercury_(planet)"), "a bracket inside the address stays");
ok(validZone("EST") === "America/New_York" && validZone("america/new_york") === "America/New_York", "EST means New York");
const P = new Presence({ file: f("pres.json") }); P.optedOut = (n) => n === "secret";
P.join({ chan: "#c", nick: "plain" }); P.nick({ old: "plain", new: "secret" });
ok(!JSON.stringify(P.history("#c", { sinceMs: 1e9 })).includes("secret"), "a change to an opted-out nick isn't recorded");
const M = new PeerSync({ file: f("peers.json") }); 
ok(typeof M.desired("sam!u@h") === "string", "peer ids work without a map passed in");
// ---- third audit: messages for people, and quotes ----
{
  const L = new ChannelLog({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "aud3-")) });
  L.addTell({ from: "dave", to: "amy", message: "the cake is ready" });
  const p1 = L.peekTells("amy");
  ok(p1.length === 1 && L.peekTells("amy").length === 1, "a waiting message is still there after it's only been looked at");
  L.dropTells(p1);
  ok(!L.hasTells("amy"), "and gone once it's been passed on");
  L.add({ chan: "#staff", nick: "amy", text: "the secret meeting is at noon" });
  ok(!L.addQuote({ nick: "amy", words: "secret meeting", addedBy: "dave", chan: "#pond" }).ok, "a line from another channel can't be quoted here");
  ok(L.addQuote({ nick: "amy", words: "secret meeting", addedBy: "dave", chan: "#staff" }).ok, "it can in its own channel");
  ok(!L.quote({ query: "secret", chan: "#pond" }).ok && L.quote({ query: "secret", chan: "#staff" }).ok, "and the quote stays there");
}
console.log(fails ? `${fails} FAILED` : "all second-audit tests passed");
process.exit(fails ? 1 : 0);
