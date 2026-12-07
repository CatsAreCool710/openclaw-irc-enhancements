// Split replies: a chatty reply of a few sentences goes out as two or three short lines with a
// typing pause between them, the way a person in the channel talks, instead of one long line.
// Short replies, actions (/me), game output and long answers handled by "more" are left whole.

// Break at a line break, or after . ! ? (and a closing quote or bracket) followed by a space and a
// capital letter, quote or bracket. Decimals ("3.5"), "e.g. this" and URLs stay in one piece.
const SENTENCE_END = /(?<=[.!?…]["'”’)\]]*)\s+(?=[A-Z0-9"'“‘(\[])/u;

export function splitChatty(text, { minChars = 140, maxParts = 3, minPart = 30 } = {}) {
  const t = String(text ?? "").trim();
  if (t.length < minChars || maxParts < 2) return [t];
  if (/^(?:\/me\s|ACTION\s)/i.test(t)) return [t];
  let pieces = t.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (pieces.length < 2) pieces = t.split(SENTENCE_END).map((s) => s.trim()).filter(Boolean);
  if (pieces.length < 2) return [t];
  // group the pieces into at most maxParts parts of roughly equal length
  const target = t.length / Math.min(maxParts, pieces.length);
  const parts = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length >= target * 0.8 && parts.length < maxParts - 1) { parts.push(cur); cur = p; }
    else cur = cur ? `${cur} ${p}` : p;
  }
  if (cur) parts.push(cur);
  // never leave a tiny part on its own
  for (let i = parts.length - 1; i > 0; i--) if (parts[i].length < minPart) { parts[i - 1] = `${parts[i - 1]} ${parts[i]}`; parts.splice(i, 1); }
  if (parts.length > 1 && parts[0].length < minPart) { parts[1] = `${parts[0]} ${parts[1]}`; parts.shift(); }
  return parts;
}

// Game text may take two lines: a line too long for one IRC message is broken at the sentence end
// nearest the middle (both halves must fit), never mid-sentence. Returns one or two lines.
export function splitGameLine(text, max = 350) {
  const t = String(text ?? "").trim();
  if (t.length <= max) return [t];
  const ends = [...t.matchAll(/(?<=[.!?…]["'”’)\]]*)\s+(?=\S)/gu)].map((x) => x.index);
  const fits = ends.filter((i) => i <= max && t.length - i - 1 <= max);
  const at = (fits.length ? fits : ends.filter((i) => i <= max)).sort((a, b) => Math.abs(a - t.length / 2) - Math.abs(b - t.length / 2))[0];
  if (at == null) return [t];
  return [t.slice(0, at).trim(), t.slice(at).trim()];
}

// How long "typing" the next part takes: about 30 ms a character, between 1.2 and 5 seconds.
export function typingDelayMs(text, { perChar = 30, min = 1200, max = 5000 } = {}) {
  return Math.max(min, Math.min(max, String(text ?? "").length * perChar));
}
