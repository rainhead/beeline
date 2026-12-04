import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEcdysis } from "../src/load-ecdysis.js";

/**
 * How a name from Ecdysis is matched to the tree: without regard to case
 * (beeline-cude), through the species aliases for a gender ending
 * (beeline-cude), and, for a subspecies the tree lacks, to its species
 * (beeline-0kj5). The archive shape is the one test/load-ecdysis.test.ts uses.
 */

const ALIASES = fileURLToPath(new URL("./fixtures/ecdysis/determiner-aliases.csv", import.meta.url));

let conn: DuckDBConnection;
const specimens: number[] = [];

beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Collector'), ('Sam Staff')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus'), ('genus', 'Megachile'), ('genus', 'Coelioxys'), ('genus', 'Andrena')`);
  for (const [genus, species] of [
    ["Bombus", "Bombus vosnesenskii"],
    ["Megachile", "Megachile rotundata"],
    ["Coelioxys", "Coelioxys moestus"],
    ["Andrena", "Andrena sladeni"],
  ]) {
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', '${species}', entity_id FROM animal WHERE scientific_name = '${genus}'`);
  }
  const sample = await insertCleanSample(conn, { specimen_count: "4" });
  specimens.length = 0;
  for (let n = 1; n <= 4; n++) {
    const [[id]] = (await rows(
      conn,
      `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${n}, '230396${n}') RETURNING entity_id`,
    )) as [[number]];
    specimens.push(Number(id));
  }
});

/** An archive whose occurrence n (1-4) is identified by each list of [name, isCurrent], oldest first. */
async function archive(identifications: Array<Array<[string, boolean]>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ecdysis-names-"));
  const occ = identifications.map((ids, i) => {
    const current = ids.find(([, cur]) => cur)?.[0] ?? "";
    return `${100 + i},WSDA_230396${i + 1},occ-${i + 1},${current},,Ellen Expert,2025,,2025-09-23 14:13:48`;
  });
  await writeFile(
    join(dir, "occurrences.csv"),
    "id,catalogNumber,recordID,scientificName,identificationQualifier,identifiedBy,dateIdentified,identificationRemarks,modified\n" + occ.join("\n") + "\n",
  );
  const ids = identifications.flatMap((list, i) =>
    list.map(([name, cur], k) => `${100 + i},Ellen Expert,2025,,${name},${cur ? 1 : 0},,id-${i + 1}-${k},2025-09-23 1${k}:13:48`),
  );
  await writeFile(
    join(dir, "identifications.csv"),
    "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,identificationRemarks,recordID,modified\n" + ids.join("\n") + "\n",
  );
  return dir;
}

const load = async (dir: string) => loadEcdysis(conn, { path: dir, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
const record = async (n: number) =>
  (
    await rows(
      conn,
      `SELECT an.scientific_name, r.verbatim_identification, r.notes FROM determination_of_record r
       JOIN animal an ON an.entity_id = r.animal_id WHERE r.specimen_id = ${specimens[n - 1]}`,
    )
  )[0];
const events = async () => Number((await rows(conn, `SELECT count(*) FROM determination WHERE channel = 'ecdysis_import'`))[0]![0]);

describe("case", () => {
  test("a name Ecdysis writes in lower case loads onto its node and is kept as written", async () => {
    const result = await load(await archive([[["bombus vosnesenskii", true]], [["megachile", true]], [["Andrena SLADENI", true]]]));
    expect(result).toMatchObject({ loaded: 3, unresolvedNames: [], filedUnder: [] });
    expect(await record(1)).toEqual(["Bombus vosnesenskii", "bombus vosnesenskii", null]);
    expect(await record(2)).toEqual(["Megachile", "megachile", null]);
    expect(await record(3)).toEqual(["Andrena sladeni", "Andrena SLADENI", null]);
  });

  test("a lower-case name the tree lacks still waits, and a reload records nothing new", async () => {
    const dir = await archive([[["megachile nonesuch", true]], [["bombus vosnesenskii", true]]]);
    const first = await load(dir);
    expect(first).toMatchObject({ loaded: 1, unresolvedNames: [{ name: "megachile nonesuch", rows: 1 }] });
    // The history row and the record that restates it.
    expect(await load(dir)).toMatchObject({ loaded: 0, alreadyLoaded: 2 });
    expect(await events()).toBe(1);
  });
});

describe("gender endings", () => {
  test("the feminine ending Ecdysis writes loads onto the node the alias names, in any case", async () => {
    // ingest/taxon-aliases.csv: Coelioxys moesta is Coelioxys moestus.
    const result = await load(await archive([[["Coelioxys moesta", true]], [["coelioxys moesta", true]]]));
    expect(result).toMatchObject({ loaded: 2, unresolvedNames: [] });
    expect(await record(1)).toEqual(["Coelioxys moestus", "Coelioxys moesta", null]);
    expect(await record(2)).toEqual(["Coelioxys moestus", "coelioxys moesta", null]);
  });

  test("a name that is neither in the tree nor an alias waits", async () => {
    const result = await load(await archive([[["Coelioxys mystica", true]]]));
    expect(result).toMatchObject({ loaded: 0, unresolvedNames: [{ name: "Coelioxys mystica", rows: 1 }] });
  });
});

describe("a subspecies the tree lacks", () => {
  test("loads under its species, as written, and is the determination of record", async () => {
    // The older, coarser identification stood as the record before (beeline-0kj5).
    const result = await load(
      await archive([[["Bombus", false], ["Bombus vosnesenskii nearctica", true]], [["Andrena sladeni nigra", false], ["Andrena", true]]]),
    );
    expect(result).toMatchObject({
      loaded: 4,
      unresolvedNames: [],
      filedUnder: [
        { name: "Andrena sladeni nigra", under: "Andrena sladeni", rows: 1 },
        { name: "Bombus vosnesenskii nearctica", under: "Bombus vosnesenskii", rows: 1 },
      ],
    });
    expect(await record(1)).toEqual(["Bombus vosnesenskii", "Bombus vosnesenskii nearctica", null]);
    // A superseded subspecies is recorded under its species too, and the current identification stays the record.
    expect(await record(2)).toEqual(["Andrena", "Andrena", null]);
  });

  test("moves to its own node when the tree gains the subspecies", async () => {
    await load(await archive([[["Bombus vosnesenskii nearctica", true]]]));
    await conn.run(
      `INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subspecies', 'Bombus vosnesenskii nearctica', entity_id FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`,
    );
    const again = await load(await archive([[["Bombus vosnesenskii nearctica", true]]]));
    // The record now names a node it did not before, so it is recorded again, carrying the history row's entry time.
    expect(again).toMatchObject({ fromRecord: 1, loaded: 1 });
    expect(await record(1)).toEqual(["Bombus vosnesenskii nearctica", "Bombus vosnesenskii nearctica", null]);
  });

  test("is recorded under its species whatever its case", async () => {
    const result = await load(await archive([[["Bombus VOSNESENSKII NEARCTICA", true]]]));
    expect(result).toMatchObject({ loaded: 1 });
    expect((await record(1))?.[0]).toBe("Bombus vosnesenskii");
  });

  test("waits when the species is not in the tree, or the name is not a trinomial", async () => {
    const result = await load(await archive([[["Bombus nonesuch nearctica", true]], [["Bombus vosnesenskii x nearctica", true]], [["Bombus (Pyrobombus)", true]]]));
    expect(result).toMatchObject({ loaded: 0, filedUnder: [] });
    expect(result.unresolvedNames.map((n) => n.name).sort()).toEqual(["Bombus (Pyrobombus)", "Bombus nonesuch nearctica", "Bombus vosnesenskii x nearctica"]);
  });
});
