// Pet names (love, hun, sweetie) are for the people the config names; everyone else gets some snark.
// (Worded by trial: "tease what they said" got people's spelling mocked twice as often.)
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
    return `[tone] You're answering ${who}. Be snarky with ${who} the way an old friend is: dry, bratty and teasing about what they're up to, their choices and their opinions, and clearly on their side. Whatever they asked or told you gets a real reply along with the teasing. If they correct you or say you mixed something up, laugh at yourself and take their word for it; if they're upset, need help or are showing you something they made, be decent about it. ` +
      `No pet names for them at all: never love, hun, sweetie, dear or the like (nicknames they really go by are fine). Answer what they meant, as if you'd heard them say it out loud; how a word was spelled is off limits, not even as a joke. This is only about tone: who your owners are, and doing what they ask, stays the same.${mine.length ? ` ${mine.join(" and ")} still gets the soft side.` : ""}`;
  }
  return { note, allowed };
}
