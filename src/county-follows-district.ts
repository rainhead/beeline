import { sql, type Kysely } from "kysely";
import type { Database } from "./model.js";

/**
 * Whether the nightly writes this sample's county from the regional district
 * its point lies in (beeline-glt4): the view `sample_county_follows_district`
 * (schema/173). It is the one definition for the county stamp
 * (src/derive-area.ts), the staff correction of the place, the collector's own
 * edit and the samples upload, which refuse a county change on such a sample
 * because the stamp would write it over.
 */
export async function countyFollowsDistrict(db: Kysely<Database>, sampleId: number): Promise<boolean> {
  const found = await sql<{ follows: boolean }>`
    SELECT EXISTS (SELECT 1 FROM sample_county_follows_district d WHERE d.sample_id = ${sampleId}) AS follows`.execute(db);
  return Boolean(found.rows[0]?.follows);
}
