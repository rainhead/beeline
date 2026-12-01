import { pathToFileURL } from "node:url";
import { openDuckDb } from "./db.js";
import { writeLegacyExport } from "./legacy-export.js";
import { sampleLogFor } from "./sample-change.js";

// CLI: pnpm legacy:export [db] [out.csv]
// The legacy-format occurrences file (beeline-6q8), written from a store the
// app is not holding. The app writes the same file nightly; this is for a
// scratch store, or for writing one by hand in maintenance mode.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dbPath = process.argv[2] ?? process.env.BEELINE_DB ?? "beeline.duckdb";
  const out = process.argv[3] ?? "data/exports/occurrences.csv";
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  // The sample change log of the store the app holds, so beelineModified is what the night writes; a scratch store has none.
  const { rows, staged } = await writeLegacyExport(conn, out, { sampleChangesPath: sampleLogFor(dbPath, process.env)?.log ?? null });
  conn.closeSync();
  console.log(`wrote ${rows} rows to ${out}${staged ? "" : " (no legacy staging in this store: legacy-only columns are blank)"}`);
}
