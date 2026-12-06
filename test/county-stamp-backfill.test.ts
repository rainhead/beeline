import { beforeEach, describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveAreas } from "../src/derive-area.js";
import { loadSpatial, openDuckDb } from "../src/db.js";
import { duckdbReader } from "../src/person-change.js";
import { readSampleChanges, readSampleLog, readStoreOrigin, recordSampleChanges, sampleHistory } from "../src/sample-change.js";
import { applyBackfill, backfillPaths, dryRunBackfill, parseBackfillInput, planBackfill } from "../src/county-stamp-backfill.js";
import { buildJobs } from "../src/app/jobs/registry.js";
import { SETTLED_SEASON, buildTestGazetteer, createMemoryDb, insertCleanSample } from "./helpers.js";

/**
 * The county changes a nightly stamp wrote on samples that share a collector, number and date, which the log did not
 * record (beeline-vdd3), filed afterwards by two administrator's jobs: a dry run and an apply.
 */

const STAMPED_AT = "2026-12-02T22:58:00.000Z";
const COWICHAN = { latitude: "48.75", longitude: "-123.70" };
const BC = { country: "'CAN'", state_province: "'BC'" };
const settled = { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` };

let conn: DuckDBConnection;
let dir: string;
let gazetteer: string;
let ids: { active: [number, number]; settled: [number, number]; alone: number };

const logPath = () => join(dir, "sample-change.csv");
const statePath = () => join(dir, "sample-state.csv");
const inputPath = () => join(dir, "backfill", "input.csv");
const paths = () => backfillPaths(logPath(), gazetteer, inputPath());

async function gazetteerWithBc(path: string): Promise<void> {
  await buildTestGazetteer(path, "build-backfill");
  const instance = await openDuckDb(path);
  const g = await instance.connect();
  await loadSpatial(g);
  await g.run(`
    INSERT INTO region VALUES
      ('CA-BC-CVRD', 'CAN', 'BC', 'Cowichan Valley', 'bc-abms', '2', 'Cowichan Valley Regional District', ST_MakeEnvelope(-124, 48.5, -123.5, 49))`);
  g.closeSync();
  instance.closeSync();
}

/** The input for the four colliding samples, as it would be made from a backup taken before the stamp. */
const input = (more = "", rows = [...ids.active, ...ids.settled]) =>
  `# expect at=${STAMPED_AT}\n${more}sample_id,old_county\n${rows.map((id) => `${id},RDN`).join("\n")}\n`;

beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  dir = await mkdtemp(join(tmpdir(), "county-backfill-"));
  gazetteer = join(dir, "gazetteer.duckdb");
  await gazetteerWithBc(gazetteer);
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Adams')");
  await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
  const bc = (number: string, more: Record<string, string> = {}) =>
    insertCleanSample(conn, { sample_number: `'${number}'`, ...BC, county: "'RDN'", ...more }, COWICHAN);
  ids = {
    active: [await bc("1"), await bc("1")],
    settled: [await bc("1", settled), await bc("1", settled)],
    alone: await bc("2"),
  };
  const paths = { log: logPath(), state: statePath() };
  const record = (opts: Parameters<typeof recordSampleChanges>[2]) => recordSampleChanges(duckdbReader(conn), paths, opts);
  await record({ source: "reconcile" });
  // The snapshot as the release before the fix left production's: no mark, no row for a colliding sample.
  const lines = (await readFile(statePath(), "utf8")).split("\n");
  lines[0] = lines[0]!.split(",").slice(0, 3).join(",");
  const colliding = new Set([...ids.active, ...ids.settled].map(String));
  await writeFile(statePath(), lines.filter((l, i) => i < 2 || !colliding.has(l.split(",")[0]!)).join("\n"));
  // The night's stamp, and the pass that follows it: it records the sample that stands alone, and seeds the others.
  await deriveAreas(conn, gazetteer, { stampCounties: true });
  const pass = await record({ source: "coordinates", at: STAMPED_AT });
  expect(pass).toMatchObject({ appended: 1, seeded: 4 });
});

describe("filing the county changes the log lacks", () => {
  it("the log lacks them, and the dry run lists each for review without writing the log", async () => {
    expect((await readSampleChanges(logPath())).map((c) => c.sample_id)).toEqual([String(ids.alone)]);
    await mkdirp();
    await writeFile(inputPath(), input("# expect rows=4 active=2 settled=2\n"));
    const before = await readFile(logPath(), "utf8");
    const said = await dryRunBackfill(conn, paths());
    expect(said).toContain("4 samples (2 active, 2 settled");
    expect(said).toContain("4 to file");
    expect(await readFile(logPath(), "utf8")).toBe(before);
    const csv = (await readFile(join(dir, "backfill", "dry-run.csv"), "utf8")).trimEnd().split("\n");
    expect(csv[0]).toBe("sample_id,program,season,reference,colliding_now,old_county,new_county,gazetteer_county,point,location_source,at,store,reason,status,problem");
    expect(csv).toHaveLength(5);
    expect(csv[1]).toContain(`${ids.active[0]},`);
    expect(csv[1]).toContain(",active,");
    expect(csv[1]).toContain(",RDN,Cowichan Valley,Cowichan Valley,");
    expect(csv[1]).toContain(`,${STAMPED_AT},`);
    expect(csv[1]).toContain(",to_file,");
    expect(csv[1]).toContain("Filed afterwards: the county stamp of");
    expect(csv[3]).toContain(",settled,");
  });

  it("the apply files an entry for each, credited to the stamp's pass and marked as filed afterwards, once", async () => {
    await mkdirp();
    await writeFile(inputPath(), input("# reason=Filed afterwards for the stamp of 2 December (beeline-vdd3)\n"));
    await dryRunBackfill(conn, paths());
    const store = (await readStoreOrigin(duckdbReader(conn))).identity;
    const lines = (await readFile(logPath(), "utf8")).split("\n").filter((l) => l !== "").length;
    const said = await applyBackfill(conn, paths());
    expect(said).toContain("4 county entries filed");
    expect(said).toContain(`the log had ${lines} lines and has ${lines + 4}`);
    const filed = (await readSampleChanges(logPath())).filter((c) => c.sample_id !== String(ids.alone));
    expect(filed).toHaveLength(4);
    for (const c of filed) {
      expect(c).toMatchObject({
        at: STAMPED_AT,
        field: "county",
        old_value: "RDN",
        new_value: "Cowichan Valley",
        author: "",
        source: "coordinates",
        reason: "Filed afterwards for the stamp of 2 December (beeline-vdd3)",
        store,
      });
    }
    // The collector cell holds the bare reference, as every pass writes it; the seed's pass said, in lines of their
    // own, that the references of the two pairs are shared.
    expect(filed.map((c) => c.collector)).toEqual(Array(4).fill("name:Ada Adams"));
    expect(((await readSampleLog(logPath())).shared ?? []).map((r) => r.collector)).toEqual(Array(2).fill("name:Ada Adams"));
    // The page of each sample of a pair shows its own entry and the other's is not shown to it.
    const log = await readSampleLog(logPath());
    const page = (id: number) =>
      sampleHistory(log, { store, id: String(id), collector: "name:Ada Adams", sample_number: "1", date_start: filed.find((c) => c.sample_id === String(id))!.date_start }, true);
    expect(page(ids.active[0]).map((c) => c.new_value)).toEqual(["Cowichan Valley"]);
    expect(page(ids.active[1]).map((c) => c.sample_id)).toEqual([String(ids.active[1])]);
    expect(await readFile(join(dir, "backfill", "sample-change.before-apply.csv"), "utf8")).not.toContain("," + String(ids.active[0]) + "\n");

    // Run again: nothing is filed twice, and the log is as it was.
    const after = await readFile(logPath(), "utf8");
    expect(await applyBackfill(conn, paths())).toContain("0 county entries filed");
    expect(await readFile(logPath(), "utf8")).toBe(after);
    expect(await dryRunBackfill(conn, paths())).toContain("4 already filed");
    // Already filed whatever the instant the input names: a rerun against another stamp's instant files nothing either.
    const store2 = (await readStoreOrigin(duckdbReader(conn))).identity;
    await writeFile(logPath(), `${(await readFile(logPath(), "utf8")).trimEnd()}\n2026-12-03T05:00:00.000Z,name:Ada Adams,2,2026-07-14,county,A,B,,coordinates,,${store2},${ids.alone}\n`);
    await writeFile(inputPath(), input().replace(STAMPED_AT, "2026-12-03T05:00:00.000Z"));
    expect(await dryRunBackfill(conn, paths())).toContain("4 already filed");
    expect(await applyBackfill(conn, paths())).toContain("0 county entries filed");
  });

  it("refuses to apply without a dry run, or one that does not say what would be filed", async () => {
    await mkdirp();
    await writeFile(inputPath(), input());
    const before = await readFile(logPath(), "utf8");
    await expect(applyBackfill(conn, paths())).rejects.toThrow(/no dry-run\.csv/);
    await dryRunBackfill(conn, paths());
    // The input changes after the file was read: the entries about to be filed are not the ones reviewed.
    await writeFile(inputPath(), input("", [ids.active[0]]));
    await expect(applyBackfill(conn, paths())).rejects.toThrow(/does not list what would be filed now/);
    expect(await readFile(logPath(), "utf8")).toBe(before);
  });

  it("fails the dry run, and so the apply, on each thing that is wrong, and files nothing", async () => {
    await mkdirp();
    const before = await readFile(logPath(), "utf8");
    // The counts the input expects are not the store's.
    await writeFile(inputPath(), input("# expect rows=4 active=3 settled=1\n"));
    await expect(dryRunBackfill(conn, paths())).rejects.toThrow(/expects 3 active and the store gives 2/);
    // An old county that is the county now, so there is no change to file.
    await writeFile(inputPath(), `# expect at=${STAMPED_AT}\nsample_id,old_county\n${ids.active[0]},Cowichan Valley\n`);
    await expect(dryRunBackfill(conn, paths())).rejects.toThrow(/1 with a problem/);
    expect(await readFile(join(dir, "backfill", "dry-run.csv"), "utf8")).toContain("the old county equals the county now");
    // A sample that does not follow its district: its county is not the gazetteer's.
    await conn.run(`UPDATE sample SET county = 'Elsewhere' WHERE entity_id = ${ids.active[1]}`);
    await writeFile(inputPath(), input("", [ids.active[1]]));
    await expect(dryRunBackfill(conn, paths())).rejects.toThrow(/1 with a problem/);
    expect(await readFile(join(dir, "backfill", "dry-run.csv"), "utf8")).toContain("the store's county is not the gazetteer's (Cowichan Valley)");
    await expect(applyBackfill(conn, paths())).rejects.toThrow(/nothing was filed/);
    // A county entry later than the stamp's.
    await conn.run(`UPDATE sample SET county = 'Cowichan Valley' WHERE entity_id = ${ids.active[1]}`);
    const store = (await readStoreOrigin(duckdbReader(conn))).identity;
    const entry = (at: string, id: number) => `${at},name:Ada Adams,1,x,county,A,B,,coordinates,,${store},${id}`;
    await writeFile(logPath(), `${(await readFile(logPath(), "utf8")).trimEnd()}\n${entry("2026-12-03T05:00:00.000Z", ids.active[1])}\n`);
    // An instant the log has no county entry at is refused, not guessed.
    await writeFile(inputPath(), input().replace(STAMPED_AT, "2026-12-09T00:00:00.000Z"));
    await expect(dryRunBackfill(conn, paths())).rejects.toThrow(/not the stamp's/);
    await writeFile(inputPath(), input("", [ids.active[1]]));
    // The later entry for this sample is a problem.
    await expect(dryRunBackfill(conn, paths())).rejects.toThrow(/a later county entry/);
    expect((await readFile(logPath(), "utf8")).startsWith(before.trimEnd())).toBe(true);
  });

  it("plans from nothing but the file, the store and the log, and reads the input exactly", async () => {
    await mkdirp();
    await writeFile(inputPath(), input("# reason=x\n# expect rows=4\n"));
    const plan = await planBackfill(conn, paths());
    expect(plan).toMatchObject({ at: STAMPED_AT, stamped: 1, reason: "x", problems: [] });
    expect(plan.rows.map((r) => r.colliding_now)).toEqual([true, true, true, true]);
    expect(() => parseBackfillInput("sample_id\n1\n")).toThrow(/header/);
    expect(() => parseBackfillInput("sample_id,old_county\n1,A\n")).toThrow(/at=/);
    // A quoted county that holds a newline and a line beginning with # is data, not metadata.
    const parsed = parseBackfillInput(`# expect at=${STAMPED_AT}\nsample_id,old_county\n7,"A\n# reason=not this\nB"\n`);
    expect(parsed.rows).toEqual([{ sample_id: "7", old_county: "A\n# reason=not this\nB" }]);
    expect(parsed.reason).toBeNull();
    expect(() => parseBackfillInput("sample_id,old_county\n1,A\n1,B\n")).toThrow(/twice/);
    expect(() => parseBackfillInput("# nonsense\nsample_id,old_county\n1,A\n")).toThrow(/reason=/);
    expect(() => parseBackfillInput("sample_id,old_county\n")).toThrow(/no rows/);
  });

  it("refuses a sample that also follows its point, and an apply on a dry run written for another store", async () => {
    await mkdirp();
    await conn.run(`UPDATE sample SET inat_observation_id = 4242 WHERE entity_id = ${ids.active[0]}`);
    await writeFile(inputPath(), input("", [ids.active[0]]));
    await expect(dryRunBackfill(conn, paths())).rejects.toThrow(/also follows its point/);
    await writeFile(inputPath(), input("", [ids.settled[0]]));
    await dryRunBackfill(conn, paths());
    const file = join(dir, "backfill", "dry-run.csv");
    const store = (await readStoreOrigin(duckdbReader(conn))).identity;
    await writeFile(file, (await readFile(file, "utf8")).replace(store, "1"));
    const before = await readFile(logPath(), "utf8");
    await expect(applyBackfill(conn, paths())).rejects.toThrow(/another store/);
    expect(await readFile(logPath(), "utf8")).toBe(before);
  });

  it("is two jobs that only a person starts: no schedule, no waiting work", () => {
    const jobs = buildJobs({
      syncProjects: [],
      sweepDays: 1,
      personChangesPath: join(dir, "p.csv"),
      sampleChangesPath: logPath(),
      sampleStatePath: statePath(),
    });
    for (const name of ["county-stamp-backfill-dry-run", "county-stamp-backfill-apply"]) {
      const job = jobs.find((j) => j.name === name);
      expect(job?.schedule).toEqual({ kind: "onDemand" });
      expect(job?.waiting).toBeUndefined();
    }
  });
});

async function mkdirp() {
  await mkdir(join(dir, "backfill"), { recursive: true });
}
