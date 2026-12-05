import type { Kysely } from "kysely";
import type { Database } from "../model.js";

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

/** The lists there are, by the name in their address. */
export const SUGGESTION_KINDS: Readonly<Record<string, SuggestionKind>> = {
  collectors: collectorSuggestions,
};
