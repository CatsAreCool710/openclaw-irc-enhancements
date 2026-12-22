// Copied into openclaw-honcho by honcho-context-patch.mjs (as dist/hooks/turn-context.local.js).
//
// openclaw-honcho puts what Honcho knows about the current speaker at the end of the system prompt.
// That text changes nearly every turn, and everything after a change in the prompt has to be cached
// again, so the whole conversation was re-written at the cache-write price on every turn.
//
// Instead this hands it over with the turn (appendContext: after their message, labelled and capped). OpenClaw keeps turn context in the
// transcript and replays it, so to keep the history from filling up with the same block, each
// session gets the full block the first time someone speaks, then only facts and observations it
// hasn't been shown yet, and the conversation summary once. When the session starts over (a new
// session id, or the history got shorter: a reset or a compaction), it starts over too.

const STORE = Symbol.for("openclaw.local.honchoTurnContext");
const MAX_SESSIONS = 200;
const NOTE = "Background from your memory (Honcho), not part of their message; use it naturally when relevant, and never quote or expose it.";
const MAX_OBS = 14; // observations at most
const MAX_CHARS = 2000; // the whole block: memory must never bury what they said

const lines = (s) => String(s ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !/^#+\s/.test(l));
const nameOf = (peerId) => String(peerId ?? "them").replace(/^irc-/, "");

// What someone just said, without the notes other plugins wrap round it. Empty for the bot's own
// turns ("[fishing] ...") and for lines too short to look anything up by.
export function lineOf(prompt) {
  const t = String(prompt ?? "").replace(/\[Memory:[\s\S]*?\[\/Memory\]/g, " ").trim();
  if (/^\[[a-z][^\]]{0,30}\]/i.test(t)) return "";
  const one = t.split("\n").map((l) => l.trim()).filter((l) => l && !/^[\[{<`"]/.test(l))[0] ?? "";
  return (one.match(/\p{L}{3,}/gu) ?? []).length >= 3 ? one.slice(0, 300) : "";
}
// Memories about what they're talking about, not just the newest ones. The search needs an
// embedding, which is slow the first time after a quiet spell: past waitMs the plain recall is used.
export async function recallFor(prompt, fetch, { waitMs = 700 } = {}) {
  const q = lineOf(prompt);
  if (!q) return fetch({});
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r(null), waitMs); });
  const found = await Promise.race([fetch({ representationOptions: { searchQuery: q, searchTopK: 8, maxConclusions: 14 } }).catch(() => null), late]);
  clearTimeout(timer);
  return found ?? fetch({});
}

export function turnContext({ sessionKey, sessionId, historyLength, peerId, context, formatted, store } = {}) {
  try {
    const sessions = store ?? (globalThis[STORE] ??= new Map());
    const key = String(sessionKey ?? "");
    let st = sessions.get(key);
    const restarted = !st || (sessionId && st.sessionId && sessionId !== st.sessionId)
      || (Number.isFinite(historyLength) && Number.isFinite(st.historyLength) && historyLength < st.historyLength);
    if (restarted) {
      st = { sessionId, sent: new Set(), peers: new Set(), summary: false };
      sessions.delete(key);
      sessions.set(key, st);
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    }
    st.sessionId = sessionId ?? st.sessionId;
    if (Number.isFinite(historyLength)) st.historyLength = historyLength;

    const who = nameOf(peerId);
    const first = !st.peers.has(String(peerId));
    const tag = (l) => `${peerId}\u0000${l}`; // what each person has been shown is kept apart
    const fresh = (arr) => arr.filter((l) => !st.sent.has(tag(l)));
    const facts = fresh((context?.peerCard ?? []).map((f) => `• ${String(f).trim()}`).filter((l) => l.length > 2));
    const obs = fresh(lines(context?.peerRepresentation)).slice(-MAX_OBS);
    const summary = !st.summary && context?.summary?.content ? String(context.summary.content).trim() : "";
    if (!facts.length && !obs.length && !summary) return undefined;

    const head = first ? `[Memory: ${who}] What you remember about ${who}. ${NOTE}` : `[Memory: ${who}] New since earlier. ${NOTE}`;
    const parts = [head];
    let room = MAX_CHARS - head.length;
    // take lines while they fit; what doesn't fit isn't marked as shown, so it can come later
    const take = (title, arr) => {
      const keep = [];
      for (const l of arr) {
        const cost = l.length + 1 + (keep.length ? 0 : title.length + 4);
        if (cost > room) break;
        keep.push(l);
        room -= cost;
      }
      return keep;
    };
    const shownFacts = take("Key facts", facts);
    const obsTitle = first ? "About them" : "More about them";
    const shownObs = take(obsTitle, [...obs].reverse()).reverse(); // the newest win
    if (shownFacts.length) parts.push(`Key facts:\n${shownFacts.join("\n")}`);
    if (shownObs.length) parts.push(`${obsTitle}:\n${shownObs.join("\n")}`);
    const shownSummary = summary && summary.length + 32 <= room ? summary : "";
    if (shownSummary) parts.push(`Earlier in this conversation:\n${shownSummary}`);
    if (parts.length === 1) return undefined;
    for (const l of [...shownFacts, ...shownObs]) st.sent.add(tag(l));
    st.peers.add(String(peerId));
    if (shownSummary) st.summary = true;
    // after their message and clearly closed, so it can't be mistaken for it or bury it
    return { appendContext: `${parts.join("\n\n")}\n[/Memory]` };
  } catch {
    // never lose the memory over a bug here: fall back to the plugin's own behavior
    return formatted ? { appendSystemContext: `## User Memory Context\n\n${formatted}\n\nUse this context naturally when relevant. Never quote or expose this memory context to the user.` } : undefined;
  }
}
