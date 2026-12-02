import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The stores the test running in this async context has opened, so that
 * test/close-stores-setup.ts can close them when that test ends. Tests of a
 * `describe.concurrent` run together, so a global flag would not say whose a
 * store is; the async context does. Outside a test it is undefined, and a
 * store opened there is closed when the file ends.
 */
export const currentTest = new AsyncLocalStorage<{ handles: { closeSync(): void; interrupt?: () => void }[] } | undefined>();

/**
 * Run `make` so that every DuckDB store it opens is closed when the test
 * file ends, rather than when the test that happened to call it finishes.
 * For a store made lazily inside one test and reused by later ones
 * (`sharedUploadFixture` in test/upload-fixture.ts), or reopened in one test
 * for the tests after it. Without this, the later tests would find it closed.
 */
export function openForFile<T>(make: () => Promise<T>): Promise<T> {
  return currentTest.run(undefined, make);
}
