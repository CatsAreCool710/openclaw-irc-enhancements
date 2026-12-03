// Quiet controls per channel: "silent" (only owners and channel ops reach the bot, so they can
// lift it) or "owners" (only owners), for a set time or until lifted, plus scheduled quiet hours.
import fs from "node:fs";
import path from "node:path";

const low = (s) => String(s ?? "").toLowerCase();
const hm = (s) => { const m = String(s ?? "").match(/^(\d{1,2}):(\d{2})$/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

export class Quiet {
  constructor({ file, quietHours = {}, now = () => Date.now() } = {}) {
    this.file = file;
    this.quietHours = quietHours; // { "#chan": { start: "23:00", end: "07:00", timeZone: "UTC", mode: "silent" } }
    this.now = now;
    try { this.state = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.state = {}; }
  }
  #save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state, null, 1), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
  set({ chan, minutes, mode = "silent", by }) {
    const m = ["silent", "owners"].includes(mode) ? mode : "silent";
    const mins = Math.min(Math.max(Number(minutes) || 30, 1), 24 * 60);
    this.state[low(chan)] = { mode: m, until: this.now() + mins * 60_000, by };
    this.#save();
    return { ok: true, message: `${m === "owners" ? "Owners-only" : "Quiet"} mode in ${chan} for ${mins} minute${mins === 1 ? "" : "s"}${by ? `, set by ${by}` : ""}.` };
  }
  clear(chan) {
    const had = Boolean(this.state[low(chan)]);
    delete this.state[low(chan)];
    this.#save();
    return { ok: true, message: had ? `Quiet mode lifted in ${chan}.` : `${chan} wasn't quiet.` };
  }
  #inQuietHours(chan) {
    const q = this.quietHours[low(chan)] ?? this.quietHours[chan];
    if (!q) return null;
    const s = hm(q.start), e = hm(q.end);
    if (s === null || e === null) return null;
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: q.timeZone || "UTC", hour: "numeric", minute: "numeric", hourCycle: "h23" })
      .formatToParts(new Date(this.now())).map((x) => [x.type, x.value]));
    const n = (Number(p.hour) % 24) * 60 + Number(p.minute);
    const inside = s <= e ? n >= s && n < e : n >= s || n < e;
    return inside ? { mode: q.mode === "owners" ? "owners" : "silent", reason: `quiet hours ${q.start}-${q.end}` } : null;
  }
  // Current quiet mode for a channel, or null.
  current(chan) {
    const st = this.state[low(chan)];
    if (st && st.until > this.now()) return { mode: st.mode, reason: `quiet until ${new Date(st.until).toISOString().slice(11, 16)} UTC`, until: st.until };
    if (st) { delete this.state[low(chan)]; this.#save(); }
    return this.#inQuietHours(chan);
  }
  // Should this line be held back? isOp: channel operator (silent mode lets ops through).
  blocks({ chan, isOwner = false, isOp = false }) {
    const q = this.current(chan);
    if (!q || isOwner) return null;
    if (q.mode === "silent" && isOp) return null;
    return q.reason;
  }
}
