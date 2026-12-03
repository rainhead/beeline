import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, aroundEach } from "vitest";
import { currentTest } from "./close-stores.js";

/**
 * Closes every DuckDB connection and instance a test file opens (beeline-hv18).
 *
 * A store that is not closed keeps about 8 MB and 15 threads until its Vitest
 * worker exits, and a test file opens hundreds: measured on 2026-12-02, 100
 * unclosed copies of the schema grew one process from 206 MB and 71 threads to
 * 1,005 MB and 1,605 threads, and closed ones did not grow it at all. Before
 * this file one worker peaked at 2.2 GB (test/listings.test.ts).
 *
 * What a test (or its hooks) opens is closed when that test ends, found by
 * async context (`currentTest`, test/close-stores.ts) so that tests of a
 * `describe.concurrent` close only their own; what is opened outside a test
 * (module scope, beforeAll) is closed when the file ends.
 *
 * The same wrapper gives each store one DuckDB thread (see below).
 *
 * It wraps `DuckDBInstance.create`, `fromCache` and `connect` of the library
 * itself, not our helpers, because stores are also opened inside `src/`
 * (`openMemoryDuckDb`, `openDuckDb`) and directly in tests, and the library's
 * methods are the one place all of them go through. The library is not bundled
 * by Vitest, so the setup file and the code under test share one copy of it.
 */
type Handle = { closeSync(): void; interrupt?: () => void };
const perFile: Handle[] = [];
const closed = new WeakSet<object>();

function track<T extends Handle>(handle: T): T {
  const original = handle.closeSync.bind(handle);
  handle.closeSync = () => {
    closed.add(handle);
    original();
  };
  const test = currentTest.getStore();
  if (test) test.handles.push(handle);
  else perFile.push(handle);
  return handle;
}

const state = globalThis as { __beelineCloseStores?: boolean };
if (!state.__beelineCloseStores) {
  state.__beelineCloseStores = true;
  const wrap = (name: "create" | "fromCache") => {
    const original = DuckDBInstance[name].bind(DuckDBInstance) as (...a: unknown[]) => Promise<DuckDBInstance>;
    (DuckDBInstance as unknown as Record<string, unknown>)[name] = async (path: unknown, options?: Record<string, string>) => {
      // One thread for every store a test opens, unless the test or the code
      // under test sets its own: DuckDB defaults to one thread per core, which
      // is 12 on Hostess, in each of up to a dozen workers (beeline-hv18).
      const instance = track(await original(path, { threads: "1", ...options }));
      const connect = instance.connect.bind(instance);
      instance.connect = async () => track(await connect());
      return instance;
    };
  };
  wrap("create");
  wrap("fromCache");
}
void DuckDBConnection; // DuckDBConnection.create goes through instance.connect, which is wrapped above.

/**
 * Connections first (each was pushed after its instance, so reversing the list
 * does it), then instances. A store the test closed itself is skipped. A
 * query still running (a test that timed out) is interrupted first; closing
 * then neither throws nor waits for it, which was checked by hand on this
 * DuckDB version. Anything else `closeSync` throws is reported, not hidden.
 */
function closeAll(list: Handle[]): void {
  for (const handle of list.splice(0).reverse()) {
    if (closed.has(handle)) continue;
    try {
      handle.interrupt?.();
      handle.closeSync();
    } catch (error) {
      console.warn(`close-stores: closeSync failed: ${(error as Error).message}`);
    }
  }
}

// Wraps each test and its hooks, so the test's own afterEach hooks still see
// their stores open, and tests that run concurrently each close only their own.
aroundEach(async (runTest) => {
  const handles: Handle[] = [];
  try {
    await currentTest.run({ handles }, runTest);
  } finally {
    closeAll(handles);
  }
});
afterAll(() => closeAll(perFile));
