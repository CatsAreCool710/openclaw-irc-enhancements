// Honcho memory clean-up. Honcho (https://honcho.dev) keeps the raw conversation and the facts it
// learns from it ("conclusions"). It has no call to delete a person or a single message, but each
// conclusion can be deleted, so "forget me" removes every fact Honcho holds about a person and
// every fact recorded from their point of view. Their raw messages stay in the channel's session
// (Honcho can only delete a whole session), but they are no longer summarized into anything.

const trimSlash = (s) => String(s ?? "").replace(/\/+$/, "");

export class HonchoMemory {
  constructor({ url = "http://127.0.0.1:8000", workspace = "openclaw", apiKey, timeoutMs = 10_000, fetchImpl = globalThis.fetch } = {}) {
    Object.assign(this, { url: trimSlash(url), workspace, apiKey, timeoutMs, fetchImpl });
  }

  async #call(method, pathPart, body) {
    const res = await this.fetchImpl(`${this.url}/v3/workspaces/${encodeURIComponent(this.workspace)}${pathPart}`, {
      method,
      headers: { "content-type": "application/json", ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Honcho ${method} ${pathPart}: HTTP ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async peers() {
    const out = [];
    for (let page = 1; page <= 100; page++) {
      const d = await this.#call("POST", `/peers/list?page=${page}&size=100`, {});
      out.push(...(d?.items ?? []).map((p) => p.id));
      if (!d?.pages || page >= d.pages) break;
    }
    return out;
  }

  // Every conclusion about a peer (observed) or from a peer's point of view (observer).
  async conclusions(peerId) {
    const seen = new Map();
    for (const role of ["observed_id", "observer_id"]) {
      for (let page = 1; page <= 1000; page++) {
        const d = await this.#call("POST", `/conclusions/list?page=${page}&size=100`, { filters: { [role]: peerId } });
        for (const c of d?.items ?? []) seen.set(c.id, c);
        if (!d?.pages || page >= d.pages) break;
      }
    }
    return [...seen.values()];
  }

  async deleteConclusion(id) { await this.#call("DELETE", `/conclusions/${encodeURIComponent(id)}`); }

  // Sessions and messages, for sending channel lines (see honchofeed.js). peerConfigs maps a peer
  // id to { observe_me, observe_others }.
  async ensureSession(id, peerConfigs = {}) { return this.#call("POST", "/sessions", { id, peers: peerConfigs }); }
  async addPeers(sessionId, peerConfigs) { return this.#call("POST", `/sessions/${encodeURIComponent(sessionId)}/peers`, peerConfigs); }
  async addMessages(sessionId, messages) { return this.#call("POST", `/sessions/${encodeURIComponent(sessionId)}/messages`, { messages }); }

  // Delete everything Honcho concluded about these peers. Returns { deleted, failed }.
  async forgetPeers(peerIds) {
    let deleted = 0, failed = 0;
    for (const peerId of new Set(peerIds)) {
      for (const c of await this.conclusions(peerId)) {
        try { await this.deleteConclusion(c.id); deleted++; } catch { failed++; }
      }
    }
    return { deleted, failed };
  }
}
