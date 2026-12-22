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

// Story replies (a story game's turn): as many lines as it takes, about 200 characters each (never
// over `max`) and ending at a sentence where it can, instead of "say more for the rest". Paragraphs stay apart.
export function splitStory(text, max = 350, maxLines = 10, soft = 200) {
  const t = String(text ?? "").trim();
  if (t.length <= max) return [t];
  const lines = [];
  for (const para of t.split(/\n+/).map((s) => s.trim()).filter(Boolean)) {
    let cur = "";
    for (const s of para.split(/(?<=[.!?…]["'”’)\]]*)\s+(?=\S)/u)) {
      const pieces = s.length <= max ? [s] : (s.match(new RegExp(`.{1,${max}}(?:\\s|$)|\\S{${max}}`, "gu")) ?? [s]).map((x) => x.trim());
      for (const p of pieces) {
        // a new line once this one is a comfortable length (about 200), and always before it gets too long
        if (cur && (cur.length >= soft || `${cur} ${p}`.length > max)) { lines.push(cur); cur = p; } else cur = cur ? `${cur} ${p}` : p;
      }
    }
    if (cur) lines.push(cur);
  }
  // past maxLines, the rest rides on the last line (OpenClaw will wrap that one)
  if (lines.length > maxLines) lines.splice(maxLines - 1, lines.length, lines.slice(maxLines - 1).join(" "));
  return lines;
}

// How long "typing" the next part takes: about 30 ms a character, between 1.2 and 5 seconds.
export function typingDelayMs(text, { perChar = 30, min = 1200, max = 5000 } = {}) {
  return Math.max(min, Math.min(max, String(text ?? "").length * perChar));
}

// Text cut to fit IRC's 512-byte lines: at most `max` bytes each (not characters: Cyrillic takes two,
// emoji four), at a space where there is one, never inside a character.
export function lineParts(text, max = 400) {
  const out = [];
  let rest = String(text ?? "");
  while (Buffer.byteLength(rest, "utf8") > max) {
    let at = 0, bytes = 0, space = 0;
    for (const ch of rest) {
      bytes += Buffer.byteLength(ch, "utf8");
      if (bytes > max) break;
      if (ch === " ") space = at;
      at += ch.length;
    }
    const cut = space > at / 2 ? space : at;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}
