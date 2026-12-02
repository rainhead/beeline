import { sql, type Kysely } from "kysely";
import type { Database } from "./model.js";

/**
 * Whether the nightly writes this sample's county from the regional district
 * its point lies in (beeline-glt4): the view `sample_county_follows_district`
 * (schema/173). It is the one definition for the county stamp
 * (src/derive-area.ts), the staff correction of the place, the collector's own
 * edit and the samples upload, which refuse a county change on such a sample
 * because the stamp would write it over.
 *
 * `province` is the province the sample will have once a save is written, as
 * it would be stored (the view compares exactly BC, so "bc" does not follow). A
 * sample recorded as WA whose point is in a BC district follows its district
 * the moment its province becomes BC, so a save that sets the province to BC
 * with a county is refused too. The conditions but the province are the view
 * `sample_district_point`, which the view above reads; without `province`,
 * the sample's stored province is the one asked.
 */
export async function countyFollowsDistrict(db: Kysely<Database>, sampleId: number, province?: string | null): Promise<boolean> {
  // As the view compares the stored province: exactly BC. The callers pass the province as the save would write it.
  if (province !== undefined && province !== "BC") return false;
  const found =
    province === undefined
      ? await sql<{ follows: boolean }>`
          SELECT EXISTS (SELECT 1 FROM sample_county_follows_district d WHERE d.sample_id = ${sampleId}) AS follows`.execute(db)
      : await sql<{ follows: boolean }>`
          SELECT EXISTS (SELECT 1 FROM sample_district_point d WHERE d.sample_id = ${sampleId}) AS follows`.execute(db);
  return Boolean(found.rows[0]?.follows);
}
