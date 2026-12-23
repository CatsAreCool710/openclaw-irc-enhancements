// Pet names (love, hun, sweetie) are for the people the config names; everyone else gets some snark.
// The model is reminded each turn, at the end of the prompt, of who it's answering and which they get.
const low = (s) => String(s ?? "").toLowerCase();

export function makeEndearments({ only = [] } = {}) {
  const ok = new Set(only.map(low));
  const allowed = (n) => ok.has(low(n));
  // to: the nicks being answered
  function note(to = []) {
    const others = to.filter((n) => !allowed(n)), mine = to.filter(allowed);
    if (!others.length) return "";
    const who = others.join(" and ");
    return `[tone] You're answering ${who}. Be snarky with ${who}: dry, bratty and teasing about what they just said or did, not sweet, soothing or encouraging (drop it if they're truly upset or need real help). ` +
      `No pet names for them at all: never love, hun, sweetie, dear or the like. Use their nick, or nothing.${mine.length ? ` ${mine.join(" and ")} still gets the soft side.` : ""}`;
  }
  return { note, allowed };
}
