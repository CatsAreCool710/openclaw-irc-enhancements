// Operations for the bot's owner: tell the configured people (reportTo) when IRC has been
// disconnected for a while and when it's back, and send a short daily spending report.
import fs from "node:fs";
import path from "node:path";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;

export class Ops {
  constructor({ file, reportTo = [], send, status, usage, now = () => Date.now(), timeZone = "UTC",
    downAlertMs = 5 * 60_000, reportHour = 9, botNick = "The bot" } = {}) {
    this.file = file;
    this.reportTo = reportTo.filter(Boolean);
    this.send = send;     // async (messages:{to,text}[])
    this.status = status; // async () => ({ connected: boolean })
    this.usage = usage;   // async () => OpenRouter /key data or null
    this.now = now;
    this.tz = timeZone;
    this.downAlertMs = downAlertMs;
    this.reportHour = reportHour;
    this.botNick = botNick;
    try { this.st = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.st = {}; }
  }
  #save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.st, null, 1), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
  async #tell(text) {
    if (!this.reportTo.length || !this.send) return false;
    await this.send(this.reportTo.map((to) => ({ to, text })));
    return true;
  }
  #clock(t) {
    return new Intl.DateTimeFormat("en-US", { timeZone: this.tz, hour: "numeric", minute: "2-digit" }).format(new Date(t));
  }
  async checkConnection() {
    let connected;
    try { connected = (await this.status())?.connected; } catch { return; }
    const now = this.now();
    if (connected === false) {
      this.st.downSince ??= now;
      if (!this.st.alerted && now - this.st.downSince >= this.downAlertMs) {
        const mins = Math.round((now - this.st.downSince) / 60_000);
        if (await this.#tell(`Heads up: ${this.botNick} has been disconnected from IRC since ${this.#clock(this.st.downSince)} (${mins} minutes). OpenClaw keeps retrying; check the gateway if it doesn't come back.`).catch(() => false))
          this.st.alerted = true;
      }
      this.#save();
    } else if (connected === true && this.st.downSince) {
      if (this.st.alerted) {
        const mins = Math.round((now - this.st.downSince) / 60_000);
        await this.#tell(`${this.botNick} is back on IRC after about ${mins} minutes away.`).catch(() => {});
      }
      delete this.st.downSince;
      delete this.st.alerted;
      this.#save();
    }
  }
  #today() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: this.tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(this.now()));
  }
  #hour() {
    return Number(new Intl.DateTimeFormat("en-US", { timeZone: this.tz, hour: "numeric", hourCycle: "h23" }).format(new Date(this.now()))) % 24;
  }
  // Build the spending report text from OpenRouter's key data (usage is the running total in USD).
  reportText(d) {
    const prev = this.st.lastUsage;
    const since = prev !== undefined && d.usage >= prev ? d.usage - prev : null;
    const parts = [
      since !== null ? `${money(since)} since yesterday's report` : `${money(d.usage_daily)} so far today (UTC)`,
      `${money(d.usage_monthly)} this month`,
    ];
    if (d.limit != null) parts.push(`${money(d.limit_remaining)} left of the ${money(d.limit)} limit`);
    return `Daily OpenRouter spending: ${parts.join(", ")}.`;
  }
  async dailyReport({ force = false } = {}) {
    const day = this.#today();
    if (!force && (this.st.lastReportDay === day || this.#hour() < this.reportHour)) return false;
    let d;
    try { d = await this.usage(); } catch { return false; }
    if (!d || typeof d.usage !== "number") return false;
    const text = this.reportText(d);
    if (!(await this.#tell(text).catch(() => false))) return false;
    this.st.lastUsage = d.usage;
    this.st.lastReportDay = day;
    this.#save();
    return text;
  }
}
