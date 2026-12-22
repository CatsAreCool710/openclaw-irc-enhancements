import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Birthdays, parseDate } from "../lib/birthdays.js";
import { Ops } from "../lib/ops.js";
import { ChannelLog } from "../lib/chanlog.js";
import { Reminders, nextRepeat } from "../lib/reminders.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helper-"));
const NOW = Date.UTC(2026, 11, 2, 20, 0); // Wed 11:00 AKST
let t = NOW;
console.log("birthdays");
ok(JSON.stringify(parseDate("March 14")) === '{"month":3,"day":14}' && parseDate("14th of mar").day === 14 && !parseDate("feb 30"), "date parsing");
t = Date.UTC(2026, 2, 14, 15, 0); // 7am AKDT, 3/14
const B = new Birthdays({ defaultZone: "America/Anchorage", defaultChan: "#chan", file: path.join(dir, "b.json"), now: () => t, rand: () => 0 });
ok(!B.set({ nick: "bob", date: "march 14", by: "alice" }).ok, "can't set someone else's");
ok(B.set({ date: "March 14", by: "alice" }).ok && B.set({ date: "March 14", by: "dave", timeZone: "Europe/London" }).ok, "set own (with zone)");
const d1 = B.due();
ok(d1.length === 1 && d1[0].nick === "dave" && d1[0].text.includes("dave"), "London is past 9am, Alaska isn't yet");
ok(B.due().length === 0, "handed out once, not again while it's being sent");
B.greeted(d1[0]);
ok(B.set({ date: "March 14", by: "dave" }).ok, "sets it again");
t += 3 * 3_600_000;
const d2 = B.due();
ok(d2.map((x) => x.nick).join() === "alice", "the far-west zone greeted at 9am local, and setting it again earns no second greeting");
t += 11 * 60_000;
ok(B.due().map((x) => x.nick).join() === "alice", "one that never went out is tried again");
B.greeted(d2[0]); t += 11 * 60_000;
ok(B.due().length === 0, "only once per year");
ok(B.upcoming({ days: 400 }).message.includes("alice today"), "upcoming");

console.log("repeating reminders");
const fri8 = Date.UTC(2026, 11, 4, 17, 0); // Fri 8am AKST
ok(nextRepeat(fri8, "weekdays", "America/Anchorage") === Date.UTC(2026, 11, 7, 17, 0), "weekdays skip the weekend");
ok(nextRepeat(fri8, "daily", "America/Anchorage") === Date.UTC(2026, 11, 5, 17, 0), "daily");
ok(nextRepeat(Date.UTC(2027, 2, 13, 17, 0), "daily", "America/Anchorage") === Date.UTC(2027, 2, 14, 16, 0), "keeps 8am across the DST change");
let sent = [];
t = NOW;
const R = new Reminders({ timeZone: "America/Anchorage", file: path.join(dir, "r.json"), send: async (m) => sent.push(...m), now: () => t, botNick: "Helper" });
const r = await R.create({ from: "alice", what: "stand up", when: "20m", repeat: "daily", chan: "#other" });
ok(r.ok && r.message.includes("every day until cancelled"), "repeat confirmed");
t += 21 * 60_000; await R.tick();
ok(sent.length === 1 && sent[0].to === "#other", "goes to the channel it was set in");
ok(R.list({ nick: "alice" }).message.includes("(daily)"), "still pending after firing");
t += 86_400_000; await R.tick();
ok(sent.length === 2, "fires again the next day");

console.log("ops (reports only to reportTo)");
let told = [];
let conn = true;
const O = new Ops({ timeZone: "America/Anchorage", file: path.join(dir, "ops.json"), reportTo: ["owner1"], send: async (m) => told.push(...m), now: () => t,
  status: async () => ({ connected: conn }), usage: async () => ({ usage: 2.5, usage_daily: 0.4, usage_monthly: 2.5, limit: 100, limit_remaining: 97.5 }) });
conn = false; await O.checkConnection(); t += 6 * 60_000; await O.checkConnection();
ok(told.length === 1 && told[0].to === "owner1" && told[0].text.includes("disconnected"), "disconnect alert after 5 minutes, only to the owner");
await O.checkConnection();
ok(told.length === 1, "alerted once");
conn = true; await O.checkConnection();
ok(told.at(-1).text.includes("back on IRC"), "back again message");
t = Date.UTC(2026, 11, 3, 19, 0); // 10am AKST
const rep1 = await O.dailyReport();
ok(rep1 && rep1.includes("$0.40 so far today") && rep1.includes("$97.50 left"), "first report");
ok(!(await O.dailyReport()), "one report per day");
t += 86_400_000;
O.usage = async () => ({ usage: 3.1, usage_daily: 0.2, usage_monthly: 3.1, limit: 100, limit_remaining: 96.9 });
ok((await O.dailyReport()).includes("$0.60 since yesterday's report"), "next report shows spend since the last");
ok(told.every((m) => m.to === "owner1"), "never sent to anyone else");

console.log("stats and per-channel catch-up");
let lt = NOW;
const L = new ChannelLog({ dir: path.join(dir, "log"), timeZone: "America/Anchorage", now: () => lt });
for (const [n, c, txt] of [["alice", "#c", "pizza pizza tonight"], ["bob", "#c", "pizza again"], ["alice", "#c", "yes pizza"], ["carol", "#other", "secret plans"]]) { lt += 60_000; L.add({ chan: c, nick: n, text: txt }); }
const st = L.stats({ chan: "#c", botNick: "Echo", hourZone: "America/Anchorage" }).text;
ok(st.includes("3 lines from 2 people") && st.includes("alice 2") && st.includes("pizza (4)") && !st.includes("secret"), "channel stats");
ok(L.stats({ chan: "#c", nick: "alice", botNick: "Echo" }).text.includes("number 1 talker"), "personal stats");
ok(!L.catchup({ nick: "zed", chan: "#c", hours: 1 }).text.includes("secret"), "catch-up only covers the asking channel");


fs.rmSync(dir, { recursive: true });
console.log(fails ? `${fails} FAILED` : "all helper tests passed");
process.exit(fails ? 1 : 0);
