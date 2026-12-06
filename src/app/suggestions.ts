import { sql, type Kysely } from "kysely";
import type { Database } from "../model.js";
import { areaDisplayName } from "../area-name.js";
import { countyName } from "../label-text.js";
import { ownSamplesSql, placeColumns, withheld, type Reader } from "./listings.js";
import type { Messages } from "./messages/index.js";

/**
 * The lists a combobox on a listing offers as the reader types (beeline-td4v).
 * Each kind is one list, served at `/suggestions/<kind>.json` and searched in
 * the browser by the combobox island (its `src` attribute, src/app/islands/
 * combobox.ts), so a page carries none of them. A new kind (host plants,
 * places, beeline-f32m, beeline-y2ic) adds an entry to `SUGGESTION_KINDS`
 * and nothing else on the server.
 *
 * A list is built for the reader who asks, never from the whole store: a
 * kind that must hide something from some readers (places on withheld
 * samples) takes the reader in `SuggestionContext`.
 */

/** One suggestion: `value` fills the box; `note` sits beside it in secondary text. */
export interface Suggestion {
  value: string;
  note?: string;
}

/** What a kind may need to build its list. */
export interface SuggestionContext {
  /** Whose records "mine" means; the signed-in person unless acting for another. */
  personId: number;
  /** Said where a person has no program on record, so two people with one name can still be told apart. */
  noProgram: string;
  /** Who is reading, as the listings' place filter takes them: staff, or a volunteer and the samples they collected. */
  reader: Reader;
  /** The message catalog, for the words in a note. */
  m: Messages;
}

type SuggestionKind = (db: Kysely<Database>, ctx: SuggestionContext) => Promise<Suggestion[]>;

/**
 * Every person who is a collector on at least one sample, by display name: the
 * names every reader already sees in the listings' Collectors column. Never an
 * iNaturalist login, never a person on no sample. Where two people share a
 * name, each carries a note with the abbreviation of their program, as the
 * Specimens table's hover text reads it (`collectorsOf` with `withPrograms`,
 * src/app/listings.ts); the value filled in is still the name alone.
 */
export async function collectorSuggestions(db: Kysely<Database>, ctx: SuggestionContext): Promise<Suggestion[]> {
  const rows = await db
    .selectFrom("person as p")
    .leftJoin("person_membership as pm", "pm.person_id", "p.entity_id")
    .leftJoin("program as pg", "pg.entity_id", "pm.program_id")
    .leftJoin("program_abbreviation as pab", "pab.program_id", "pm.program_id")
    .select(["p.entity_id as person_id", "p.display_name"])
    .select((eb) => eb.fn.coalesce("pab.abbreviation", "pg.code").as("program"))
    .where((eb) =>
      eb.exists(eb.selectFrom("sample_collector as c").select("c.sample_id").whereRef("c.person_id", "=", "p.entity_id")),
    )
    .orderBy("p.display_name")
    .orderBy("p.entity_id")
    .execute();
  const named = new Map<string, number>();
  for (const r of rows) named.set(r.display_name, (named.get(r.display_name) ?? 0) + 1);
  return rows.map((r) => ({
    value: r.display_name,
    ...((named.get(r.display_name) ?? 0) > 1 ? { note: r.program ?? ctx.noProgram } : {}),
  }));
}

/**
 * The host plants in use on samples, one row for each plant, for the Host
 * plant filter (beeline-f32m). `hostMatches` (src/app/listings.ts) finds a
 * sample by the name as observed, by what iNaturalist calls the host now, and
 * by that taxon's common name, so each row fills the text that finds the
 * plant: its current name where the host resolves to a taxon (`sample_host`,
 * which reads a host with a name and no id through the taxon its name comes
 * to, as the filter does), with the common name as the note; otherwise the
 * name as observed, which has no note. Two rows never fill the same text,
 * whatever the case, and the row for a resolved plant wins over an as-observed
 * name that spells it the same. A plant that resolves is not also offered by
 * the names its samples were observed under: typing one of those still filters,
 * but is not suggested. The same list for every reader: the listings show a
 * sample's host to everyone, whether or not its location is withheld.
 */
export async function hostPlantSuggestions(db: Kysely<Database>): Promise<Suggestion[]> {
  const resolved = await sql<{ name: string; common: string | null }>`
    SELECT h.current_name AS name, min(h.common_name) AS common
    FROM sample_host h WHERE h.current_name IS NOT NULL AND trim(h.current_name) <> ''
    GROUP BY h.current_name`.execute(db);
  const observed = await sql<{ name: string }>`
    SELECT DISTINCT trim(s.host_name_as_observed) AS name
    FROM sample s
    WHERE trim(coalesce(s.host_name_as_observed, '')) <> ''
      AND NOT EXISTS (SELECT 1 FROM sample_host h WHERE h.sample_id = s.entity_id AND h.current_name IS NOT NULL)`.execute(db);
  const seen = new Set<string>();
  const out: Suggestion[] = [];
  const add = (value: string, note: string | null) => {
    const key = value.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ value: value.trim(), ...(note !== null && note.trim() !== "" ? { note: note.trim() } : {}) });
  };
  for (const r of resolved.rows) add(r.name, r.common);
  for (const r of observed.rows) add(r.name, null);
  return out.sort((a, b) => a.value.toLowerCase().localeCompare(b.value.toLowerCase()) || a.value.localeCompare(b.value));
}

/**
 * The places a reader's place filter can search, for the Place filter
 * (beeline-y2ic), built from exactly the values `placeMatches` reads and
 * through the same rule that hides a withheld sample's place from a reader
 * (`placeColumns`, `withheld`): a locality or a county that only a withheld
 * sample would show is not offered, a state always is (a withheld sample keeps
 * its state), and an area only where a sample the reader may see lies inside
 * it, the rule `listedArea` applies. Staff see everything. A volunteer sees a
 * withheld sample's place in this list only if they collected it, or the same
 * place is on a sample not withheld from them. No counts.
 *
 * What a row fills is text the filter finds (`placeWords`): a state as stored
 * (`OR`), a county as `Benton County, OR` (the filter drops "County", and the
 * state is a second word to find), an area by its name, a locality as it is.
 * The stored state is the two-letter code, so `OR` also finds any place whose
 * text holds "or": the filter is looser than the suggestion says, and no
 * suggestion can be tighter without changing the filter. Order: states, then
 * counties, then areas, then localities, each alphabetical, so a short typed
 * word meets the broad places first.
 */
export async function placeSuggestions(db: Kysely<Database>, ctx: SuggestionContext): Promise<Suggestion[]> {
  const { reader, m } = ctx;
  const p = placeColumns(reader);
  const own = reader.staff ? sql`` : sql`LEFT JOIN ${ownSamplesSql(reader)} own ON own.sample_id = s.entity_id`;
  const places = await sql<{ locality: string | null; county: string | null; state: string | null; country: string | null }>`
    SELECT DISTINCT ${p.locality} AS locality, ${p.county} AS county, s.state_province AS state, s.country AS country
    FROM sample s ${own}`.execute(db);
  const areas = await sql<{ kind: keyof Messages["combobox"]["areaKind"]; name: string }>`
    SELECT DISTINCT sac.kind AS kind, sac.name AS name
    FROM sample s ${own}
    JOIN sample_area_current sac ON sac.sample_id = s.entity_id
    WHERE NOT ${withheld(reader)} AND sac.kind <> 'county'`.execute(db);

  const clean = (v: string | null) => (v ?? "").trim();
  const regionName = (code: string) => (Object.hasOwn(m.combobox.regions, code) ? m.combobox.regions[code] : undefined);
  const states: Suggestion[] = [];
  const counties: Suggestion[] = [];
  const localities: Suggestion[] = [];
  const seenState = new Set<string>();
  const seenCounty = new Set<string>();
  for (const r of places.rows) {
    const state = clean(r.state);
    if (state !== "" && !seenState.has(state)) {
      seenState.add(state);
      const note = regionName(state);
      states.push({ value: state, ...(note === undefined ? {} : { note }) });
    }
    const county = countyName(r.county);
    // The county as a person says it, once: the county's own row and the note of each locality in it.
    const label = county === "" ? state : `${county}${r.country === "USA" ? " County" : ""}${state === "" ? "" : `, ${state}`}`;
    if (county !== "" && !seenCounty.has(label.toLowerCase())) {
      seenCounty.add(label.toLowerCase());
      const note = regionName(state);
      counties.push({ value: label, ...(note === undefined ? {} : { note }) });
    }
    const locality = clean(r.locality);
    if (locality !== "") localities.push({ value: locality, ...(label === "" ? {} : { note: label }) });
  }
  const named = new Map<string, Suggestion>();
  for (const a of areas.rows.sort((x, y) => x.kind.localeCompare(y.kind))) {
    const value = areaDisplayName(a.name).trim();
    if (value !== "" && !named.has(value.toLowerCase())) named.set(value.toLowerCase(), { value, note: m.combobox.areaKind[a.kind] });
  }
  const byValue = (a: Suggestion, b: Suggestion) =>
    a.value.toLowerCase().localeCompare(b.value.toLowerCase()) || a.value.localeCompare(b.value) || (a.note ?? "").localeCompare(b.note ?? "");
  const seenLocality = new Set<string>();
  const distinctLocalities = localities.sort(byValue).filter((l) => {
    const key = `${l.value}\u0000${l.note ?? ""}`;
    if (seenLocality.has(key)) return false;
    seenLocality.add(key);
    return true;
  });
  return [...states.sort(byValue), ...counties.sort(byValue), ...[...named.values()].sort(byValue), ...distinctLocalities];
}

/** The lists there are, by the name in their address. */
export const SUGGESTION_KINDS: Readonly<Record<string, SuggestionKind>> = {
  collectors: collectorSuggestions,
  "host-plants": (db) => hostPlantSuggestions(db),
  places: placeSuggestions,
};

/**
 * The kinds whose list depends on who asks. Their response is not kept by the
 * browser at all: the address is the same for every reader and for the person
 * someone is acting as, so a kept copy could show a reader another's list.
 */
export const READER_KINDS: ReadonlySet<string> = new Set(["places"]);
