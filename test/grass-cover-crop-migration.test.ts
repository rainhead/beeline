import { copyFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { SETTLED_SEASON, createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/** migrations/0134 clears the rank of the one id-less host filed as an order, 'Grass cover crop' (beeline-nju9). */
it("clears only the guarded row's rank, and is harmless run twice", async () => {
  const { conn } = await createMemoryDb();
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Ash')");
  const date = `${SETTLED_SEASON}-06-01`;
  const host = async (name: string, rank: string, taxon: string) => {
    const id = await insertCleanSample(conn, { date_start: `'${date}'`, date_end: `'${date}'` });
    await conn.run(
      `UPDATE sample SET host_name_as_observed = '${name}', host_rank = '${rank}', host_inat_taxon_id = ${taxon} WHERE entity_id = ${id}`,
    );
    return id;
  };
  const target = await host("Grass cover crop", "order", "NULL");
  const otherName = await host("Poales", "order", "NULL");
  const withTaxon = await host("Grass cover crop", "order", "12345");
  const otherRank = await host("Grass cover crop", "genus", "NULL");

  const ranks = () =>
    rows(conn, `SELECT host_rank FROM sample WHERE entity_id IN (${target}, ${otherName}, ${withTaxon}, ${otherRank}) ORDER BY entity_id`);
  const expected = [[null], ["order"], ["order"], ["genus"]];

  const dir = await mkdtemp(join(tmpdir(), "migration-0134-"));
  await copyFile(join(MIGRATIONS_DIR, "0134-grass-cover-crop-has-no-rank.sql"), join(dir, "9999-under-test.sql"));
  expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);
  expect(await ranks()).toEqual(expected);

  await conn.run(await readFile(join(MIGRATIONS_DIR, "0134-grass-cover-crop-has-no-rank.sql"), "utf8"));
  expect(await ranks()).toEqual(expected);
});
