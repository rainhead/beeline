import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { QC_RULE_NAMES } from "../src/app/listings.js";
import { createKysely } from "../src/db.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The samples listing's filter for one kind of flag (beeline-ik0d, Peter 2026-11-04). It was the Flags column's, and is
 * now in the Specimens column's menu (beeline-8jj2.4); the cell's own lines are test/samples-specimens-cell.test.ts's.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const s = en.listings.status;

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const [[staff]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`,
  )) as [[number]];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  // A locality too long for a label, and held by staff with a reason.
  const held = await insertCleanSample(conn, { sample_number: "'H'", locality: "'Finley National Wildlife Refuge'" });
  await conn.run(
    `INSERT INTO sample_hold (sample_id, reason, held_by)
     VALUES (${held}, 'Pin is in the river; asked the collector to move it', ${staff})`,
  );
  // Five kinds of flag at once (accuracy, no locality, place abbreviation,
  // and two more): more than a cell shows.
  const many = await insertCleanSample(
    conn,
    { sample_number: "'M'", locality: "NULL", county: "NULL", country: "'United States'" },
    { coordinate_uncertainty_m: "500" },
  );
  const clean = await insertCleanSample(conn, { sample_number: "'C'" });
  // One specimen each for the held and the clean sample, for /specimens.
  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${held}, 1, '25000901'), (${clean}, 1, '25000902')`,
  );
  // Staff's own sample, obscured on iNaturalist and held with a note that
  // says where: a volunteer browsing every record is not shown the location,
  // so not the note either.
  const obscured = await insertCleanSample(conn, { sample_number: "'O'", geoprivacy: "'obscured'" });
  await conn.run(
    `INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${obscured}, 'Behind 1234 Elm St', ${staff})`,
  );
  const [[volunteer]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('Vi Volunteer', 'Vi', 'Volunteer') RETURNING entity_id`,
  )) as [[number]];
  const paths = await scratchPaths();
  const appAs = (personId: number) =>
    createApp({
      ...paths,
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login: "someone", iconUrl: null }),
    });
  const app = appAs(staff);
  const get = async (path: string) => (await app.request(path)).text();
  const getAsVolunteer = async (path: string) => (await appAs(volunteer).request(path)).text();
  return { get, getAsVolunteer, conn, ids: { held, many, clean, obscured } };
}

const link = (id: number) => `href="/samples/${id}"`;

describe("the filter for one kind of flag", () => {
  it("filters to one kind of flag", async () => {
    const { get, ids } = await setup();
    const page = await get("/samples?scope=all&flag=staff_hold");
    expect(page).toContain(link(ids.held));
    expect(page).not.toContain(link(ids.many));
    expect(page).not.toContain(link(ids.clean));
    expect(page).toContain(`${en.listings.filters.flagKind}: ${s.flag.staff_hold}`);
    // On specimens it narrows by their sample, as the severity filter does,
    // rather than naming a filter it does not apply (CodeRabbit).
    const specimens = await get("/specimens?scope=all&flag=staff_hold");
    expect(specimens).toContain(`${en.listings.filters.flagKind}: ${s.flag.staff_hold}`);
    expect(specimens).toContain("25000901");
    expect(specimens).not.toContain("25000902");
    // Not a rule: ignored, as any other unknown value is.
    const unknown = await get("/samples?scope=all&flag=nonsense");
    for (const id of [ids.held, ids.many, ids.clean]) expect(unknown).toContain(link(id));
  });

  it("names exactly the rules the schema declares", async () => {
    const { conn } = await createMemoryDb();
    const ruleNames = (await rows(conn, "SELECT name FROM qc_rule ORDER BY name")).map(([name]) => name as string);
    expect([...QC_RULE_NAMES].sort()).toEqual(ruleNames);
    expect(Object.keys(s.flag).sort()).toEqual(ruleNames);
  });
});
