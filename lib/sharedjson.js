// A small JSON file two copies of the plugin may both use: read again whenever it changed on disk, so
// neither writes back what it remembers from before the other's change.
import fs from "node:fs";
import path from "node:path";

export class SharedJson {
  constructor(file, fallback) { this.file = file; this.fallback = fallback; this.sig = null; this.value = undefined; }
  #sig() { try { const s = fs.statSync(this.file); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return ""; } }
  get() {
    const sig = this.file ? this.#sig() : "";
    if (this.value === undefined || (sig && sig !== this.sig)) {
      try { this.value = JSON.parse(fs.readFileSync(this.file, "utf8")) ?? this.fallback(); } catch { this.value ??= this.fallback(); }
      this.sig = sig;
    }
    return this.value;
  }
  set(v) { this.value = v; }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.value, null, 1), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.sig = this.#sig();
  }
}
