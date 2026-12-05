import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * The image files of issues (src/app/newsletter-files.ts): a failed write leaves no half-written file, and the
 * error that comes out is the write's own, even when the clean-up fails too.
 */

const fail = vi.hoisted(() => ({ rename: true, rm: false }));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (...args: Parameters<typeof real.rename>) => {
      if (fail.rename) throw new Error("rename went wrong");
      return real.rename(...args);
    },
    rm: async (...args: Parameters<typeof real.rm>) => {
      if (fail.rm) throw new Error("removal went wrong");
      return real.rm(...args);
    },
  };
});

const { writeImageIfMissing } = await import("../src/app/newsletter-files.js");

const BYTES = Buffer.from("made-up image bytes");

describe("writing an image file", () => {
  it("removes the temporary file and rethrows the original error when the rename fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "newsletter-files-"));
    fail.rename = true;
    fail.rm = false;
    await expect(writeImageIfMissing(dir, BYTES)).rejects.toThrow("rename went wrong");
    expect(await readdir(dir)).toEqual([]);
  });

  it("rethrows the original error even when the removal fails as well", async () => {
    const dir = await mkdtemp(join(tmpdir(), "newsletter-files-"));
    fail.rename = true;
    fail.rm = true;
    await expect(writeImageIfMissing(dir, BYTES)).rejects.toThrow("rename went wrong");
  });

  it("writes the file when nothing fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "newsletter-files-"));
    fail.rename = false;
    fail.rm = false;
    expect(await writeImageIfMissing(dir, BYTES)).toBe(true);
    expect(await readdir(dir)).toHaveLength(1);
    expect(await writeImageIfMissing(dir, BYTES)).toBe(false);
  });
});
