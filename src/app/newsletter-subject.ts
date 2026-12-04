/**
 * What an issue's email subject says beyond the newsletter's standing title (beeline-2zej.7).
 *
 * A list's subject reads "[Melittologist] Master Melittologist: Weekly communique". The page heading already says
 * which newsletter and which day, so only an addition ("CORRECTED", "(special edition)", ", conference edition with
 * Zoom link") is worth showing. The stored subject is never changed.
 */

/** Whether two words are the same word to the stem: "Melittology" and "Melittologist" are, "Master" and "Mason" are not. */
function sameStem(a: string, b: string): boolean {
  const x = fold(a).text;
  const y = fold(b).text;
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  const shorter = Math.min(x.length, y.length);
  return n >= Math.min(shorter, Math.max(4, shorter - 3));
}

/**
 * Lower case with accents removed ("communiqué" becomes "communique"), and where each letter of the result sits in
 * the original, so a match found in the folded text can be cut out of the text as written.
 */
function fold(text: string): { text: string; at: number[] } {
  let out = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    for (const ch of text[i]!.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()) {
      out += ch;
      at.push(i);
    }
  }
  return { text: out, at };
}

/** A letter or a digit, which a word is made of. */
const WORD = /[\p{L}\p{N}]/u;

const EDGE = /^[\s:,\-–—]+|[\s:,\-–—]+$/g;

/** Whether one pair of brackets wraps the whole of the text: "(a)" does, "(a) b (c)" does not. */
function wrappedInBrackets(text: string): boolean {
  if (!text.startsWith("(") || !text.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i === text.length - 1;
  }
  return false;
}

const tidy = (text: string): string => {
  let out = text.replace(/\s+/g, " ").replace(EDGE, "");
  while (wrappedInBrackets(out)) out = out.slice(1, -1).replace(EDGE, "");
  return out;
};

/**
 * What the subject says beyond the standing title, or "" where it says nothing more.
 *
 * The standing title is not stored. It is made from the newsletter itself: the leading `[list tag]` goes, then
 * the newsletter's name, wherever it stands, in any capitals, with or without accents, or cut short by up to three
 * letters at its end ("Weekly communiqu"), then the program's name followed by a colon, when that stands just
 * before the name. The program is matched by stem, since the program is "Master Melittology" and its subjects say
 * "Master Melittologist". Spaces and `: , - – —` at either end of what is left go, and so do brackets, but only
 * where one pair wraps everything that is left. The remaining words keep their capitals and accents. A subject
 * that does not hold the name is shown whole, less the list tag.
 */
export function extraSubject(subject: string, newsletterName: string, programName: string): string {
  const s = subject.replace(/^\s*\[[^\]]*\]\s*/, "").trim();
  const { text: lower, at } = fold(s);
  const name = fold(newsletterName.trim()).text;
  let start = -1;
  let length = 0;
  for (let cut = 0; start === -1 && name !== "" && cut <= 3 && name.length - cut >= 4; cut++) {
    const part = name.slice(0, name.length - cut);
    // Only as whole words: a cut-short name must not be found inside a longer word.
    for (let found = lower.indexOf(part); found !== -1; found = lower.indexOf(part, found + 1)) {
      const end = found + part.length;
      if ((found === 0 || !WORD.test(lower[found - 1]!)) && (end === lower.length || !WORD.test(lower[end]!))) {
        start = found;
        length = part.length;
        break;
      }
    }
  }
  if (start === -1) return tidy(s);
  const from = at[start]!;
  const to = start + length < at.length ? at[start + length]! : s.length;
  let before = s.slice(0, from);
  const after = s.slice(to);
  const programWords = programName.split(/\s+/).filter((w) => w !== "");
  const colon = /^(.*?)\s*:\s*$/.exec(before);
  if (colon !== null && programWords.length > 0) {
    const words = colon[1]!.split(/\s+/).filter((w) => w !== "");
    if (words.length >= programWords.length) {
      const tail = words.slice(words.length - programWords.length);
      if (tail.every((w, i) => sameStem(w, programWords[i]!))) {
        before = words.slice(0, words.length - programWords.length).join(" ");
      }
    }
  }
  return tidy(`${before} ${after}`);
}
