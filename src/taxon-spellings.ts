import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseCsv } from "./corrections.js";

/**
 * The spellings the Identify specimens picker does not offer (beeline-4e8c).
 *
 * The tree holds two nodes for some species whose names differ only in the
 * ending of the epithet (Lasioglossum aspilurum and aspilurus). Both stay in
 * the tree and every stored determination keeps its own node; this file only
 * says which of the two the picker lists for a new determination. Each row
 * names the spelling left out and the one offered in its place, so changing a
 * choice is editing a row. The app reads the file from its own image: there is
 * no table, and a row naming a node the store lacks simply has no effect.
 *
 * Read strictly and refused rather than repaired, like src/taxon-curation.ts.
 */

export interface TaxonSpellingRow {
  rank: string;
  /** The spelling the picker does not offer. */
  name: string;
  /** The spelling it offers instead. */
  offered_name: string;
  decided_by: string;
  decided_on: string;
  reason: string;
}

export const CURATED_TAXON_SPELLINGS = fileURLToPath(new URL("../ingest/taxon-spellings.csv", import.meta.url));

export const SPELLING_COLUMNS = ["rank", "name", "offered_name", "decided_by", "decided_on", "reason"] as const;
const HEADER = SPELLING_COLUMNS.join(",");

const isDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
};

/** The longest run of letters two words share from their start. */
const commonStart = (a: string, b: string) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

/** Why this row cannot be used, or null if it can. */
export function spellingProblem(row: TaxonSpellingRow): string | null {
  if (row.rank === "" || row.name === "" || row.offered_name === "") return "rank, name and offered_name are required";
  if (row.rank !== "species") return `'${row.rank}' is not a rank this file covers (species)`;
  const [genus, epithet, ...more] = row.name.split(" ");
  const [offeredGenus, offeredEpithet, ...offeredMore] = row.offered_name.split(" ");
  if (genus === undefined || epithet === undefined || more.length > 0 || offeredGenus === undefined || offeredEpithet === undefined || offeredMore.length > 0) {
    return "a species name is a genus and an epithet";
  }
  if (genus !== offeredGenus) return `'${row.name}' and '${row.offered_name}' are in different genera`;
  if (epithet === offeredEpithet) return "the two names are the same";
  // Only the ending may differ: the names share their start, and what is left of each is a short ending.
  const shared = commonStart(epithet, offeredEpithet);
  if (shared < 4 || epithet.length - shared > 3 || offeredEpithet.length - shared > 3) {
    return `'${epithet}' and '${offeredEpithet}' differ by more than the ending`;
  }
  if (!isDate(row.decided_on)) return `decided_on '${row.decided_on}' is not a date (YYYY-MM-DD)`;
  if (row.decided_by.trim() === "") return "every row names who decided";
  if (row.reason.trim() === "") return "every row says why";
  return null;
}

export function parseTaxonSpellings(text: string, where: string): TaxonSpellingRow[] {
  const records = parseCsv(text, { strict: true }).filter((r) => !(r.length === 1 && r[0] === ""));
  if (records.length === 0) return [];
  const header = records[0]!;
  if (header.length !== SPELLING_COLUMNS.length || header.some((h, i) => h !== SPELLING_COLUMNS[i])) {
    throw new Error(`${where}: header is '${header.join(",")}', expected '${HEADER}'`);
  }
  const rows = records.slice(1).map((r, i) => {
    const line = i + 2;
    if (r.length !== SPELLING_COLUMNS.length) throw new Error(`${where} line ${line}: ${r.length} fields, expected ${SPELLING_COLUMNS.length}`);
    const row = Object.fromEntries(SPELLING_COLUMNS.map((c, j) => [c, r[j]!])) as unknown as TaxonSpellingRow;
    const bad = spellingProblem(row);
    if (bad !== null) throw new Error(`${where} line ${line}: ${bad}`);
    return { row, line };
  });
  const names = new Map<string, number>();
  for (const { row, line } of rows) {
    if (names.has(row.name)) throw new Error(`${where} line ${line}: '${row.name}' is decided twice (line ${names.get(row.name)})`);
    names.set(row.name, line);
  }
  for (const { row, line } of rows) {
    if (names.has(row.offered_name)) {
      throw new Error(`${where} line ${line}: '${row.offered_name}' is offered here but is itself left out on line ${names.get(row.offered_name)}`);
    }
  }
  return rows.map((r) => r.row);
}

let memo: TaxonSpellingRow[] | null = null;

/** The curated file beside the source, read once per process: it changes only with a deploy. */
export function loadTaxonSpellings(): TaxonSpellingRow[] {
  memo ??= parseTaxonSpellings(readFileSync(CURATED_TAXON_SPELLINGS, "utf8"), CURATED_TAXON_SPELLINGS);
  return memo;
}

/** One node the picker hides and the node it offers in its place. */
export interface SpellingPair {
  hidden: number;
  offered: number;
}

/**
 * Which tree nodes the rows hide, and for each the node offered instead: the one place that says what a pair of
 * twin spellings is. The picker leaves the hidden node out of its list (`entryTaxa`), and the taxon filter reads
 * a picked taxon's twins through the same pairs (`spellingGroup`), so the two cannot disagree. A row whose names
 * this tree lacks gives no pair. Nothing is read from or written to a determination.
 */
export function spellingPairs(
  nodes: readonly { id: number; rank: string; name: string }[],
  spellings: readonly TaxonSpellingRow[],
): SpellingPair[] {
  const offeredBy = new Map(spellings.map((s) => [`${s.rank} ${s.name}`, `${s.rank} ${s.offered_name}`]));
  const byKey = new Map<string, number[]>();
  for (const n of nodes) byKey.set(`${n.rank} ${n.name}`, [...(byKey.get(`${n.rank} ${n.name}`) ?? []), n.id]);
  const out: SpellingPair[] = [];
  for (const n of nodes) {
    const offered = offeredBy.get(`${n.rank} ${n.name}`);
    if (offered === undefined) continue;
    for (const id of byKey.get(offered) ?? []) out.push({ hidden: n.id, offered: id });
  }
  return out;
}

/** The node and every node that is its twin spelling, whichever of the two it was asked about. */
export function spellingGroup(pairs: readonly SpellingPair[], id: number): number[] {
  const group = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of pairs) {
      if ((group.has(p.hidden) || group.has(p.offered)) && (!group.has(p.hidden) || !group.has(p.offered))) {
        group.add(p.hidden).add(p.offered);
        grew = true;
      }
    }
  }
  return [...group].sort((a, b) => a - b);
}
