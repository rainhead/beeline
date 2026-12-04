/**
 * What an issue's email subject says beyond the newsletter's standing title (beeline-2zej.7).
 *
 * A list's subject reads "[Melittologist] Master Melittologist: Weekly communique". The page heading already says
 * which newsletter and which day, so only an addition ("CORRECTED", "(special edition)", ", conference edition with
 * Zoom link") is worth showing. The stored subject is never changed.
 */

/** Whether two words are the same word to the stem: "Melittology" and "Melittologist" are, "Master" and "Mason" are not. */
function sameStem(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  const shorter = Math.min(x.length, y.length);
  return n >= Math.min(shorter, Math.max(4, shorter - 3));
}

const EDGE = /^[\s:,\-–—()]+|[\s:,\-–—()]+$/g;

/**
 * What the subject says beyond the standing title, or "" where it says nothing more.
 *
 * The standing title is not stored. It is made from the newsletter itself: the leading `[list tag]` goes, then
 * the newsletter's name, in any capitals or cut short by up to three letters at the end of the subject, then the
 * program's name followed by a colon, when that stands just before the name. The program is matched by stem, since
 * the program is "Master Melittology" and its subjects say "Master Melittologist". Spaces and `: , - – — ( )` at
 * either end of what is left go, and the remaining words keep their capitals. A subject that does not hold the
 * name is shown whole, less the list tag.
 */
export function extraSubject(subject: string, newsletterName: string, programName: string): string {
  const s = subject.replace(/^\s*\[[^\]]*\]\s*/, "").trim();
  const lower = s.toLowerCase();
  const name = newsletterName.trim().toLowerCase();
  let start = name === "" ? -1 : lower.indexOf(name);
  let end = start + name.length;
  for (let cut = 1; start === -1 && name !== "" && cut <= 3 && name.length - cut >= 4; cut++) {
    const part = name.slice(0, name.length - cut);
    if (lower.endsWith(part)) {
      start = lower.length - part.length;
      end = lower.length;
    }
  }
  if (start === -1) return s.replace(EDGE, "");
  let before = s.slice(0, start);
  const after = s.slice(end);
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
  return `${before} ${after}`.replace(/\s+/g, " ").replace(EDGE, "");
}
