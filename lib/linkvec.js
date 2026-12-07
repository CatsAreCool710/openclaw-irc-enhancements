// Link history by meaning: "that link about braille displays" finds a page titled "Focus 40 Blue
// review". Each shared link (its title, address and the line it came with) is embedded once with
// the local Ollama embedding model and cached; a search embeds the question and ranks by
// similarity. If the model doesn't answer, callers fall back to plain word matching.
import fs from "node:fs";
import path from "node:path";

const INSTRUCT = "Instruct: Given a description of a link someone shared in chat, find the shared link it describes\nQuery: ";

export class LinkVectors {
  constructor({ dir, embedUrl = "http://127.0.0.1:11434", model = "qwen3-embedding:0.6b", dims = 512, minScore = 0.45,
    fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 15_000 } = {}) {
    Object.assign(this, { embedUrl: String(embedUrl).replace(/\/+$/, ""), model, dims, minScore, fetch: fetchImpl, now, timeoutMs });
    this.file = dir ? path.join(dir, "link-vectors.json") : null;
    this.store = {};
    try { this.store = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { /* none yet */ }
    if (this.store.model !== model || this.store.dims !== dims) this.store = { model, dims, items: {} };
  }

  #save() {
    if (!this.file) return;
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.store), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  async #embed(texts) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetch(`${this.embedUrl}/api/embed`, { method: "POST", signal: ctl.signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.model, input: texts, truncate: true }) });
      if (!res.ok) return null;
      const out = (await res.json())?.embeddings;
      if (!Array.isArray(out) || out.length !== texts.length) return null;
      return out.map((e) => { const c = e.slice(0, this.dims); const n = Math.hypot(...c) || 1; return c.map((x) => x / n); });
    } catch { return null; } finally { clearTimeout(timer); }
  }

  static text(link) {
    return `${link.title || "(no title)"}\n${link.url}\n${String(link.text ?? "").slice(0, 300)}`;
  }

  // links: [{ key, url, title, text, ... }] -> same objects with .score, best first; null if the model is down.
  async rank(query, links) {
    if (!links.length) return [];
    const items = this.store.items;
    const missing = links.filter((l) => !items[l.key] || items[l.key].title !== (l.title || ""));
    for (let i = 0; i < missing.length; i += 64) {
      const part = missing.slice(i, i + 64);
      const vs = await this.#embed(part.map(LinkVectors.text));
      if (!vs) return null;
      part.forEach((l, k) => { items[l.key] = { title: l.title || "", t: this.now(), v: vs[k].map((x) => Math.round(x * 1e4) / 1e4) }; });
    }
    if (missing.length) this.#save();
    const [q] = (await this.#embed([INSTRUCT + query])) ?? [];
    if (!q) return null;
    return links.map((l) => ({ ...l, score: items[l.key].v.reduce((s, x, d) => s + x * q[d], 0) }))
      .sort((a, b) => b.score - a.score);
  }

  // Forget vectors of links no longer in the log.
  prune(keep) {
    const items = this.store.items;
    const stale = Object.keys(items).filter((k) => !keep.has(k));
    if (!stale.length) return;
    for (const k of stale) delete items[k];
    this.#save();
  }
}
