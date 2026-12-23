// How someone talks: a handful of their own channel lines, picked fresh each time, for an impression
// of them. Commands, links, very short lines and anything about health, family, money or loss stay out.
const low = (s) => String(s ?? "").toLowerCase();
const PRIVATE = /\b(?:doctor|hospital|surgery|cancer|seizures?|diagnos\w*|medic\w*|meds|pills?|insulin|diabet\w*|blind\w*|disab\w*|wheelchair|therap\w*|depress\w*|anxi\w*|suicid\w*|funeral|died|dying|death|passed away|divorce\w*|pregnan\w*|rent|mortgage|debt|paycheck|benefits|password|address|phone number|weed|joint|smok\w*|high as|bong)\b|\S+@\S+\.\w+|https?:|www\./i;

// name: a nick, or the start of just one ("dane")
export function whoIs(lines, name, chan) {
  const n = low(name).replace(/^@/, ""), nicks = new Map();
  if (!n) return "";
  for (const e of lines) if (low(e.chan) === low(chan)) nicks.set(low(e.nick), e.nick);
  if (nicks.has(n)) return nicks.get(n);
  const near = n.length >= 4 ? [...nicks.keys()].filter((k) => k.startsWith(n)) : [];
  return near.length === 1 ? nicks.get(near[0]) : "";
}

export function sampleLines(lines, name, chan, { n = 14, from = 500, rand = Math.random } = {}) {
  const nick = whoIs(lines, name, chan);
  if (!nick) return null;
  const pool = [], seen = new Set();
  for (let i = lines.length - 1; i >= 0 && pool.length < from; i--) {
    const e = lines[i];
    if (low(e.nick) !== low(nick) || low(e.chan) !== low(chan)) continue;
    const t = String(e.text ?? "").replace(/\u0001/g, "").replace(/^ACTION\s+/, "/me ").replace(/[\u0000-\u001f"“”]/g, " ").replace(/\s+/g, " ").trim();
    if (t.length < 18 || /^[`.!]/.test(t) || PRIVATE.test(t) || seen.has(low(t))) continue;
    seen.add(low(t)); pool.push(t.slice(0, 160));
  }
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  return { nick, lines: pool.slice(0, n) };
}
