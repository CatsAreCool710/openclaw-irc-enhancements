// `slap: the classic IRC slap, sent as a real /me action with no model call.
// "`slap nick" slaps them, "`slap" or "`slap me" slaps the person asking, and slapping the bot gets
// the asker slapped back. Usually a large trout (troutChance), otherwise something sillier.

const ITEMS = [
  "a large trout", "a frozen halibut", "a soggy mitten", "a rubber chicken", "a wet noodle",
  "an Alaska-sized snowball", "a stale baguette", "a pool noodle", "a damp dish towel",
  "a very confused salmon", "a slice of cold pizza", "a feather boa", "a squeaky toy hammer",
  "a bag of frozen peas", "a sock full of pudding", "an extremely long USB cable",
];

const NICKISH = /^[A-Za-z\[\]\\`^{}|_][A-Za-z0-9\[\]\\`^{}|_-]{0,29}$/;
export const SLAP_RE = /^\s*`slap(?:\s+(.{0,60}))?\s*$/i;

export function slapAction({ from, target, botNick, rand = Math.random, troutChance = 0.6 }) {
  let who = String(target ?? "").replace(/[\u0000-\u001f]/g, "").trim().replace(/[.!?]+$/, "");
  if (!who || /^(me|myself)$/i.test(who)) who = from;
  const item = rand() < troutChance ? ITEMS[0] : ITEMS[1 + Math.floor(rand() * (ITEMS.length - 1))];
  if (botNick && who.toLowerCase() === String(botNick).toLowerCase()) {
    return `/me ducks, grabs ${item}, and slaps ${from} with it instead`;
  }
  if (!NICKISH.test(who) && who.length > 40) who = who.slice(0, 40);
  return `/me slaps ${who} around a bit with ${item}`;
}

// The note for the bot when it picks the weapon itself (the default): one /me line, its own choice.
export function slapNote({ from, target, botNick }) {
  let who = String(target ?? "").replace(/[\u0000-\u001f]/g, "").trim().replace(/[.!?]+$/, "").slice(0, 40);
  if (!who || /^(me|myself)$/i.test(who)) who = from;
  const rules = "Reply with exactly one /me action line and nothing else (start it with /me, third person, one sentence)."
    + " Pick the thing yourself: funny, inventive and a little absurd, fitting the person, what they've been talking about, or the moment if you can."
    + " A large trout is the classic; use it only now and then, and never the same thing twice in a row.";
  if (botNick && who.toLowerCase() === String(botNick).toLowerCase()) {
    return `[slap] ${from} used \`slap on you. ${rules} Dodge it and slap ${from} back with something you choose.`;
  }
  return `[slap] ${from} used \`slap on ${who}. ${rules} Slap ${who} with something you choose.`;
}

// Per channel at most one slap every `chanGapMs`, per person at most `perPerson` a minute.
export class SlapLimit {
  constructor({ chanGapMs = 5000, perPerson = 3, now = () => Date.now() } = {}) {
    Object.assign(this, { chanGapMs, perPerson, now });
    this.lastChan = new Map();
    this.byPerson = new Map();
  }
  allow(chan, nick) {
    const t = this.now();
    const c = String(chan).toLowerCase(), n = String(nick).toLowerCase();
    if (t - (this.lastChan.get(c) ?? -Infinity) < this.chanGapMs) return false;
    const recent = (this.byPerson.get(n) ?? []).filter((x) => t - x < 60_000);
    if (recent.length >= this.perPerson) { this.byPerson.set(n, recent); return false; }
    recent.push(t);
    this.byPerson.set(n, recent);
    this.lastChan.set(c, t);
    return true;
  }
}
