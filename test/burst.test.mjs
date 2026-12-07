// Quick second lines join the first instead of starting a second reply.
import { Bursts } from "../lib/burst.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
console.log("quick second lines");

const waiting = new Set();
const isWaiting = (x) => waiting.has(x.item);
const b = new Bursts({ windowMs: 4000 });
const first = { item: { note: "" } };
ok(b.decide({ chan: "#c", nick: "Dane", now: 0, isWaiting }).action === "dispatch", "a first line is a new turn");
b.started({ chan: "#c", nick: "Dane", now: 0, data: first });
waiting.add(first.item);

ok(b.decide({ chan: "#C", nick: "dane", now: 2500, isWaiting }).action === "fold", "2.5 s later, first still waiting: folded in (names case-insensitive)");
waiting.delete(first.item); // the first line's turn has started
ok(b.decide({ chan: "#c", nick: "Dane", now: 5000, isWaiting }).action === "background", "a third quick line while the bot answers: background (window counts from the last line)");
ok(b.decide({ chan: "#c", nick: "Dane", direct: true, now: 6000, isWaiting }).action === "dispatch", "a line naming the bot still gets its own turn");
ok(b.decide({ chan: "#c", nick: "Kyle", now: 6000, isWaiting }).action === "dispatch", "someone else's line is their own turn");
ok(b.decide({ chan: "#other", nick: "Dane", now: 6000, isWaiting }).action === "dispatch", "another channel is separate");

const b2 = new Bursts({ windowMs: 4000 });
b2.started({ chan: "#c", nick: "Dane", now: 0, data: { item: {} } });
b2.replied("#c");
ok(b2.decide({ chan: "#c", nick: "Dane", now: 1500, isWaiting }).action === "dispatch", "after the bot replied, the next line is a reaction: new turn");
b2.started({ chan: "#c", nick: "Dane", now: 10_000, data: { item: {} } });
ok(b2.decide({ chan: "#c", nick: "Dane", now: 14_500, isWaiting }).action === "dispatch", "more than 4 s later: new turn");

const off = new Bursts({ windowMs: 0 });
off.started({ chan: "#c", nick: "Dane", now: 0, data: { item: {} } });
ok(off.decide({ chan: "#c", nick: "Dane", now: 100, isWaiting: () => true }).action === "dispatch", "burstSeconds 0 turns it off");

console.log(fails ? `${fails} FAILED` : "all burst tests passed");
process.exit(fails ? 1 : 0);
