// Link history, per-person time zones, and long answers with "more".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChannelLog, urlsIn, linkKey } from "../lib/chanlog.js";
import { PersonZones, validZone, offsetMinutes } from "../lib/zones.js";
import { MoreBuffer, splitParts } from "../lib/more.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feat-"));

console.log("link history");
ok(urlsIn("see https://x.org/a?b=1, and (https://youtu.be/jNQXAC9IVRw). nohttps://no").join(" ") === "https://x.org/a?b=1 https://youtu.be/jNQXAC9IVRw", "finds links, drops trailing punctuation");
ok(linkKey("https://www.youtube.com/watch?v=jNQXAC9IVRw&t=3") === linkKey("https://youtu.be/jNQXAC9IVRw"), "one key for every form of a YouTube link");
let t = Date.UTC(2026, 11, 1, 12);
const L = new ChannelLog({ dir: path.join(dir, "log"), timeZone: "UTC", now: () => t });
L.add({ chan: "#c", nick: "dave", text: "cats! https://youtu.be/jNQXAC9IVRw" }); t += 60_000;
L.add({ chan: "#c", nick: "amy", text: "docs at https://example.org/guide/" }); t += 60_000;
L.add({ chan: "#d", nick: "dave", text: "other channel https://other.example/x" }); t += 60_000;
L.add({ chan: "#c", nick: "Echo", text: "here you go https://bot.example/" }); t += 60_000;
L.add({ chan: "#c", nick: "zed", text: "again https://www.youtube.com/watch?v=jNQXAC9IVRw" });
L.setTitle("https://www.youtube.com/watch?v=jNQXAC9IVRw", "Me at the zoo, by jawed (YouTube)");
let r = L.links({ chan: "#c", skipNicks: ["Echo"] });
ok(r.count === 2 && r.text.split("\n")[0].includes("zed") && r.text.includes("(Me at the zoo, by jawed (YouTube))"), "newest first, one entry per link, with titles");
ok(!r.text.includes("bot.example") && !r.text.includes("other.example"), "skips the bot's own links and other channels");
ok(L.links({ query: "zoo" }).count === 1 && L.links({ query: "guide" }).text.includes("amy"), "search matches title and link");
ok(L.links({ nick: "dave" }).count === 2, "by nick, across channels");
ok(new ChannelLog({ dir: path.join(dir, "log"), timeZone: "UTC", now: () => t }).titleOf("https://youtu.be/jNQXAC9IVRw").startsWith("Me at the zoo"), "titles persist");
L.forgetNick("amy");
ok(L.links({ query: "guide" }).count === 0, "forget me removes their links");

console.log("time zones");
ok(validZone("america/new_york") === "America/New_York" && validZone("Mars/Base") === "", "validates zone names");
const now = Date.UTC(2026, 11, 2, 20, 0); // Wed 20:00 UTC
ok(offsetMinutes("America/Anchorage", now) === -540 && offsetMinutes("Asia/Kolkata", now) === 330, "offsets");
const Z = new PersonZones({ file: path.join(dir, "tz.json"), now: () => now });
ok(Z.set({ nick: "Dave", zone: "Europe/Oslo", by: "dave" }).ok, "people set their own");
ok(!Z.set({ nick: "dave", zone: "Asia/Tokyo", by: "amy" }).ok && Z.set({ nick: "amy", zone: "x", by: "amy" }).message.includes("isn't a time zone"), "not someone else's; bad names refused");
ok(Z.set({ nick: "carol", zone: "Asia/Kolkata", by: "boss", isAdmin: true }).ok, "owners set anyone's");
let d = Z.describe("dave", { askerZone: "America/Anchorage", asker: "jer" }).message;
ok(d === "It's Wednesday 9:00 PM for dave (Europe/Oslo, 10 hours ahead of you).", `describes with difference: ${d}`);
d = Z.describe("carol", { defaultZone: "Europe/Oslo", asker: "x" }).message;
ok(d.includes("4 hours 30 minutes ahead of Europe/Oslo time"), "half-hour zones, compared with the default");
ok(!Z.describe("nobody").ok, "unknown person");
ok(new PersonZones({ file: path.join(dir, "tz.json") }).get("DAVE") === "Europe/Oslo", "persisted, any case");
ok(Z.forgetNick("dave") === "time zone" && !Z.get("dave"), "forget me");

console.log("long answers");
const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i + 1} has some words in it.`).join(" ");
const parts = splitParts(long, 300);
ok(parts.length > 3 && parts.every((p) => p.length <= 300) && parts.every((p) => p.endsWith(".")), "splits at sentence ends under the limit");
ok(parts.join(" ") === long, "nothing lost");
const M = new MoreBuffer({ maxChars: 300, keepMinutes: 15, now: () => mt });
let mt = 0;
ok(M.outgoing("#c", "short reply") === "short reply" && !M.has("#c"), "short replies untouched");
const first = M.outgoing("#c", long);
ok(first.startsWith(parts[0]) && first.endsWith(`(say "more" for the rest: ${parts.length - 1} more parts)`), "first part with a hint");
ok(M.isMoreRequest("more") && M.isMoreRequest("More please!") && M.isMoreRequest("Echo: more", "Echo") && M.isMoreRequest("more, Echo", "Echo") && M.isMoreRequest("go on"), "recognizes more");
ok(!M.isMoreRequest("I want more cake") && !M.isMoreRequest("Echo: tell me more about it", "Echo"), "but not sentences that just contain it");
ok(M.leadingMore("More. And also tell me what scripts are on the site.") === "And also tell me what scripts are on the site." && M.leadingMore("Echo: more, and what about soju?", "Echo") === "and what about soju?", "more followed by a new question: the new question is split off");
ok(M.leadingMore("more") === null && M.leadingMore("More about scripts please") === null && M.leadingMore("moore. hi there") === null && M.leadingMore("I want more. Cake.") === null, "only an exact more, then punctuation, then something new");
let got = [parts[0]];
for (let i = 0; i < 20 && M.has("#C"); i++) got.push(M.next("#c").replace(/ \(say "more".*$/, ""));
ok(got.join(" ") === long && !M.has("#c") && M.next("#c") === null, "more sends each part in turn, then stops");
ok(M.outgoing("#c", "x".repeat(320)) === "x".repeat(320), "a little over the limit isn't split");
M.outgoing("#c", long);
mt += 16 * 60_000;
ok(!M.has("#c"), "the rest expires");
const unbroken = "y".repeat(1000);
ok(splitParts(unbroken, 300).every((p) => p.length <= 300), "text with no spaces still splits");

fs.rmSync(dir, { recursive: true });
console.log(fails ? `${fails} FAILED` : "all feature tests passed");
process.exit(fails ? 1 : 0);
