// Split replies and !slap.
import { splitChatty, typingDelayMs } from "../lib/split.js";
import { slapAction, slapNote, SlapLimit, SLAP_RE } from "../lib/slap.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };

console.log("split replies");
ok(splitChatty("Short and sweet. Two sentences.").length === 1, "short replies stay whole");
const w = "It's 26 out there with snow showers all day, so the roads will be a mess. Tomorrow looks about the same, maybe a touch milder. Wednesday is the pick of the week, colder but mostly dry and calm.";
const p = splitChatty(w);
ok(p.length >= 2 && p.length <= 3 && p.join(" ") === w, `a chatty reply splits into 2-3 parts and loses nothing (${p.length})`);
ok(p.every((x) => x.length >= 30), "no tiny parts");
ok(splitChatty("Qwen 3.5 was fine and Qwen 4 is better, e.g. it handles tools well and follows the persona, which is a nice change from the older model that kept wandering off topic.").length === 1, "decimals and e.g. don't count as sentence ends");
ok(splitChatty("/me catches the snowball. Packs it tighter. Hurls it straight back at Jerry, who never saw it coming, and laughs about it for a good minute afterwards.").length === 1, "actions stay whole");
ok(splitChatty("line one has some words in it for sure, quite a few\nline two also has a few words in it, more than a handful\nand line three finishes the whole thing off nicely enough").length >= 2, "line breaks split first");
ok(splitChatty(w, { maxParts: 1 }).length === 1, "maxParts 1 turns it off");
ok(typingDelayMs("hi") === 1200 && typingDelayMs("x".repeat(1000)) === 5000 && typingDelayMs("x".repeat(100)) === 3000, "typing delay is bounded");

console.log("slap");
const r0 = () => 0, r9 = () => 0.99;
ok(slapAction({ from: "amy", target: "bob", rand: r0 }) === "/me slaps bob around a bit with a large trout", "the classic trout");
ok(/^\/me slaps bob around a bit with (?!a large trout)/.test(slapAction({ from: "amy", target: "bob", rand: r9 })), "sometimes something sillier");
ok(slapAction({ from: "amy", target: "", rand: r0 }).includes("slaps amy"), "no target slaps the asker");
ok(slapAction({ from: "amy", target: "me", rand: r0 }).includes("slaps amy"), "'me' slaps the asker");
ok(slapAction({ from: "amy", target: "Juniper", botNick: "juniper", rand: r0 }) === "/me ducks, grabs a large trout, and slaps amy with it instead", "slapping the bot backfires");
ok(!slapAction({ from: "amy", target: "bob\u0001\u0007", rand: r0 }).includes("\u0001"), "control characters removed");
ok(SLAP_RE.test("`slap bob") && SLAP_RE.test("`SLAP") && !SLAP_RE.test("`slapping bob") && !SLAP_RE.test("please `slap bob") && !SLAP_RE.test("!slap bob"), "command matching");
ok(slapNote({ from: "amy", target: "bob" }).startsWith("[slap] amy used `slap on bob.") && slapNote({ from: "amy", target: "bob" }).includes("/me"), "note: she picks, one /me line");
ok(slapNote({ from: "amy", target: "" }).includes("Slap amy with"), "note: no target means the asker");
ok(slapNote({ from: "amy", target: "Juniper", botNick: "juniper" }).includes("slap amy back"), "note: slapping her gets the asker slapped back");
let t = 0;
const L = new SlapLimit({ now: () => t });
ok(L.allow("#c", "amy") && !L.allow("#c", "bob"), "one slap per channel every 5 s");
t += 6000; ok(L.allow("#c", "amy"), "allowed again after the gap");
t += 6000; ok(L.allow("#c", "amy"), "third from amy in a minute");
t += 6000; ok(!L.allow("#c", "amy"), "fourth from amy in a minute held");
t += 6000; ok(L.allow("#c", "bob"), "others still fine");

if (fails) { console.log(`${fails} failed`); process.exit(1); }
console.log("all passed");
