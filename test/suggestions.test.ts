import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { createMemoryDb, insertCleanSample, scratchPaths } from "./helpers.js";

/**
 * The lists the listings' filter boxes offer as someone types
 * (src/app/suggestions.ts, beeline-td4v): who is offered, to whom, and how
 * two people with one name are told apart.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

async function fixture(signedInAs: "volunteer" | "staffer" | null) {
  const { instance, conn } = await createMemoryDb();
  const person = async (given: string, family: string) => {
    const [[id]] = (await (
      await conn.run(
        `INSERT INTO person (display_name, given_name, family_name) VALUES ('${given} ${family}', '${given}', '${family}') RETURNING entity_id`,
      )
    ).getRows()) as [[number]];
    return id as number;
  };
  const program = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
  const volunteer = await person("Vera", "Volunteer");
  const staffer = await person("Sam", "Staff");
  // Two people called Robin Lee, in different programs, and a third with none.
  const robinOba = await person("Robin", "Lee");
  const robinWaba = await person("Robin", "Lee");
  const robinNone = await person("Robin", "Lee");
  // A second collector on a sample, and a person on no sample at all.
  const second = await person("Sunny", "Second");
  const nobody = await person("Nora", "Nobody");
  // The one with a login: only the name may be offered, never the login.
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${volunteer}, 4242, 'vvolunteer')`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${nobody}, 4343, 'nnobody')`);
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staffer})`);
  await conn.run(
    `INSERT INTO person_membership (person_id, program_id) VALUES (${robinOba}, ${program("OBA")}), (${robinWaba}, ${program("WaBA")})`,
  );
  let n = 0;
  const sampleOf = async (collector: number) =>
    insertCleanSample(conn, { collector_id: String(collector), sample_number: `'S-${++n}'` });
  const first = await sampleOf(volunteer);
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${first}, 1, '26000001')`);
  await sampleOf(robinOba);
  await sampleOf(robinWaba);
  await sampleOf(robinNone);
  const shared = await sampleOf(staffer);
  await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${shared}, ${second}, 2)`);
  const app = createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3055" },
    inat: unusedInat,
    resolveSession: async () =>
      signedInAs === null
        ? null
        : { personId: signedInAs === "staffer" ? staffer : volunteer, login: signedInAs, iconUrl: null },
  });
  return { app };
}

type Suggestion = { value: string; note?: string };
const ask = async (as: "volunteer" | "staffer" | null, path = "/suggestions/collectors.json") => {
  const { app } = await fixture(as);
  return app.request(path);
};

describe("the collectors suggestion list", () => {
  it("is refused to someone who is not signed in", async () => {
    const res = await ask(null);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).not.toContain("json");
  });

  it("gives a volunteer and staff the same list, kept for ten minutes and private", async () => {
    const a = await ask("volunteer");
    const b = await ask("staffer");
    expect(a.status).toBe(200);
    expect(a.headers.get("cache-control")).toBe("private, max-age=600");
    // Kept only for requests with the same cookies, so not after signing out.
    expect(a.headers.get("vary")).toContain("Cookie");
    expect(await a.json()).toEqual(await b.json());
  });

  it("offers everyone on a sample by name, and no login and nobody on no sample", async () => {
    const list = (await (await ask("volunteer")).json()) as Suggestion[];
    const names = list.map((s) => s.value);
    expect(names).toContain("Vera Volunteer");
    expect(names).toContain("Sunny Second");
    expect(names).toContain("Sam Staff");
    expect(names).not.toContain("Nora Nobody");
    expect(JSON.stringify(list)).not.toMatch(/vvolunteer|nnobody/);
  });

  it("puts a note with the program beside each of two people with one name, and no note on a name that is one person's", async () => {
    const list = (await (await ask("volunteer")).json()) as Suggestion[];
    expect(list.filter((s) => s.value === "Robin Lee").map((s) => s.note).sort()).toEqual(["OBA", "WABA", en.combobox.noProgram].sort());
    expect(list.find((s) => s.value === "Vera Volunteer")).toEqual({ value: "Vera Volunteer" });
  });

  it.each(["nothing", "constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])("answers %s, which is no kind, with not found", async (name) => {
    expect((await ask("volunteer", `/suggestions/${name}.json`)).status).toBe(404);
  });
});

describe("the collector filter on the listings", () => {
  it.each(["/samples", "/specimens"])("%s draws the box as a combobox that names its list, with no names in the page", async (path) => {
    const { app } = await fixture("volunteer");
    const res = await app.request(path);
    expect(res.status).toBe(200);
    const body = await res.text();
    const at = body.indexOf('src="/suggestions/collectors.json"');
    expect(at).toBeGreaterThan(0);
    const box = body.slice(body.lastIndexOf("<beeline-combobox", at), body.indexOf("</beeline-combobox>", at));
    expect(box).toContain('free=""');
    expect(box).toContain('id="collector"');
    expect(box).toContain('name="collector"');
    // Without scripting it is a plain text box: no datalist of names.
    expect(box).not.toContain("<datalist");
    expect(box).not.toContain("<option");
  });
});
