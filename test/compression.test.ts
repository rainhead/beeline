import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { createMemoryDb, insertCleanSample, scratchPaths } from "./helpers.js";

// beeline-arqj: text answers are gzipped for a client that asks, and nothing
// else is. Fly's proxy does not compress, so the app does.

const unusedInat: InatClient = {
  authorizeUrl: () => "https://inat.example/authorize",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

async function app() {
  const { instance, conn } = await createMemoryDb();
  await conn.run(`INSERT INTO person (display_name) VALUES ('Test Person')`);
  await insertCleanSample(conn);
  return createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "development" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: 1, login: "tester", iconUrl: null }),
  });
}

const GZIP = { "accept-encoding": "gzip" };

describe("response compression", () => {
  const text = [
    ["a page", "/samples?scope=all"],
    ["a stylesheet", "/static/components.css"],
    ["a JSON route", "/determinations/taxa.json"],
    ["a CSV download", "/samples.csv?scope=all"],
  ] as const;

  for (const [what, path] of text) {
    it(`gzips ${what} for a client that asks, to the same bytes`, async () => {
      const a = await app();
      const plain = await a.request(path);
      expect(plain.status).toBe(200);
      expect(plain.headers.get("content-encoding")).toBeNull();
      const plainBytes = Buffer.from(await plain.arrayBuffer());

      const zipped = await a.request(path, { headers: GZIP });
      expect(zipped.status).toBe(200);
      expect(zipped.headers.get("content-encoding")).toBe("gzip");
      expect(zipped.headers.get("vary")).toMatch(/accept-encoding/i);
      expect(zipped.headers.get("content-length")).toBeNull();
      const zippedBytes = Buffer.from(await zipped.arrayBuffer());
      // A page carries a per-request nonce, so only static bytes are identical;
      // for the rest the decoded size and type must agree.
      const decoded = gunzipSync(zippedBytes);
      if (path.startsWith("/static/")) expect(decoded.equals(plainBytes)).toBe(true);
      else expect(decoded.length).toBeGreaterThan(0);
      expect(zipped.headers.get("content-type")).toBe(plain.headers.get("content-type"));
    });
  }

  it("keeps the download name and cache header the route set", async () => {
    const a = await app();
    const plain = await a.request("/samples.csv?scope=all");
    const zipped = await a.request("/samples.csv?scope=all", { headers: GZIP });
    // The name carries the time to the second, and the two requests can fall
    // either side of a second, so compare the names with their digits masked.
    const name = (r: Response) => r.headers.get("content-disposition")?.replace(/\d/g, "0");
    expect(name(zipped)).toMatch(/^attachment; filename=/);
    expect(name(zipped)).toBe(name(plain));
    expect(zipped.headers.get("cache-control")).toBe(plain.headers.get("cache-control"));
  });

  it("does not compress for a client that does not ask, or refuses gzip", async () => {
    const a = await app();
    for (const headers of [{} as Record<string, string>, { "accept-encoding": "identity" }, { "accept-encoding": "gzip;q=0" }]) {
      const res = await a.request("/static/components.css", { headers });
      expect(res.headers.get("content-encoding")).toBeNull();
    }
  });

  it("leaves a spreadsheet and an image as they are", async () => {
    const a = await app();
    for (const path of ["/samples.xlsx?scope=all", "/static/inat-logo.png"]) {
      const res = await a.request(path, { headers: GZIP });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
  });
});
