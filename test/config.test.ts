import { describe, expect, it } from "vitest";
import { configFromEnv } from "../src/app/config.js";

describe("configFromEnv sync settings (beeline-vni)", () => {
  it("parses comma-separated project ids and a day count", () => {
    const config = configFromEnv({ BEELINE_SYNC_PROJECTS: "18521, 166376,99706", BEELINE_SWEEP_DAYS: "30" });
    expect(config.syncProjects).toEqual([18521, 166376, 99706]);
    expect(config.sweepDays).toBe(30);
  });

  it("rejects malformed project ids at boot, not at 2am", () => {
    expect(() => configFromEnv({ BEELINE_SYNC_PROJECTS: "99706;99707" })).toThrow(/BEELINE_SYNC_PROJECTS/);
    expect(() => configFromEnv({ BEELINE_SYNC_PROJECTS: "18521,oops" })).toThrow(/BEELINE_SYNC_PROJECTS/);
  });

  it("rejects a sweep depth that is not a whole positive number of days", () => {
    expect(() => configFromEnv({ BEELINE_SWEEP_DAYS: "1yr" })).toThrow(/BEELINE_SWEEP_DAYS/);
    expect(() => configFromEnv({ BEELINE_SWEEP_DAYS: "0" })).toThrow(/BEELINE_SWEEP_DAYS/);
  });
});

describe("configFromEnv deploy safety", () => {
  it("requires BEELINE_ORIGIN outside development (beeline-4cb)", () => {
    const base = { BEELINE_ENV: "sandbox" };
    expect(() => configFromEnv(base)).toThrow(/BEELINE_ORIGIN/);
    const config = configFromEnv({ ...base, BEELINE_ORIGIN: "https://beeline.example" });
    expect(config.origin).toBe("https://beeline.example");
  });

  // The origin is concatenated into the OAuth redirect_uri, which iNaturalist
  // matches against its one registered URI exactly — and it is checked on the
  // token exchange as well as the authorize redirect, so a bad one fails
  // AFTER the person has signed in, showing only the generic failure page.
  // Refused at boot instead.
  it("refuses an origin that is not bare", () => {
    const base = { BEELINE_ENV: "sandbox" };
    const origin = (o: string) => () => configFromEnv({ ...base, BEELINE_ORIGIN: o });
    expect(origin("https://beeline.fly.dev/")).toThrow(/bare origin/); // -> //auth/inat/callback
    expect(origin("https://beeline.fly.dev/app")).toThrow(/bare origin/);
    expect(origin("beeline.fly.dev")).toThrow(/absolute URL/);
    expect(origin("ftp://beeline.fly.dev")).toThrow(/http or https/);
    expect(origin("https://beeline.fly.dev")().origin).toBe("https://beeline.fly.dev");
    expect(origin("http://localhost:3054")().origin).toBe("http://localhost:3054");
  });

  // Pinned exactly, not loosely: this is a permission list, and a name
  // arriving in it should have to arrive in a diff too.
  it("the admin roster is checked in; the env var overrides it when set", () => {
    expect(configFromEnv({}).adminLogins).toEqual([
      "rainhead",
      "amelathopoulos",
      "clankford",
      "bzand",
      "karen_wright",
      "beesofcanada",
    ]);
    expect(configFromEnv({ BEELINE_ADMIN_LOGINS: "rainhead, amelathopoulos" }).adminLogins).toEqual([
      "rainhead",
      "amelathopoulos",
    ]);
    expect(configFromEnv({ BEELINE_ADMIN_LOGINS: "" }).adminLogins).toEqual([]); // explicit nobody
  });
});

describe("configFromEnv feedback address", () => {
  it("takes one address or a comma-separated list, and nothing means no link", () => {
    expect(configFromEnv({}).feedbackEmail).toBeNull();
    expect(configFromEnv({ BEELINE_FEEDBACK_EMAIL: " a@example.org " }).feedbackEmail).toBe("a@example.org");
    expect(configFromEnv({ BEELINE_FEEDBACK_EMAIL: "a@example.org,b@example.org" }).feedbackEmail).toBe(
      "a@example.org,b@example.org",
    );
  });

  it("refuses anything that would break out of the mailto's address", () => {
    for (const bad of ["a@example.org?cc=x@evil.example", "a@example.org#x", "a@example.org&body=x", "a b@example.org", "nobody"]) {
      expect(() => configFromEnv({ BEELINE_FEEDBACK_EMAIL: bad })).toThrow(/BEELINE_FEEDBACK_EMAIL/);
    }
  });
});

describe("configFromEnv error reporting", () => {
  it("reports nowhere without a DSN", () => {
    expect(configFromEnv({}).sentryDsn).toBeNull();
    expect(configFromEnv({ SENTRY_DSN: "  " }).sentryDsn).toBeNull();
    expect(configFromEnv({ SENTRY_DSN: " https://key@example.invalid/1 " }).sentryDsn).toBe("https://key@example.invalid/1");
  });

  it("names the release after Fly's deployment tag unless told otherwise", () => {
    expect(configFromEnv({}).release).toBeNull();
    expect(configFromEnv({ FLY_IMAGE_REF: "registry.fly.io/beeline:deployment-01M3G930QECMR7WVXDVVFP1CH8" }).release).toBe(
      "deployment-01M3G930QECMR7WVXDVVFP1CH8",
    );
    expect(configFromEnv({ FLY_IMAGE_REF: "registry.fly.io/beeline:deployment-x", BEELINE_RELEASE: "v1" }).release).toBe("v1");
  });
});

describe("configFromEnv REGISTRATION_EMAIL_KEY (beeline-w8ab.7)", () => {
  it("is off when unset, and read when it decodes to 32 bytes or more", () => {
    expect(configFromEnv({}).registrationEmailKey).toBeNull();
    const key = Buffer.alloc(48, 3).toString("base64");
    expect(configFromEnv({ REGISTRATION_EMAIL_KEY: key }).registrationEmailKey?.length).toBe(48);
  });

  it("stops boot on a key that is too short", () => {
    expect(() => configFromEnv({ REGISTRATION_EMAIL_KEY: "c2hvcnQ=" })).toThrow(/REGISTRATION_EMAIL_KEY/);
  });
});

describe("configFromEnv sample files (beeline-j5bd)", () => {
  it("refuses a journal that is the frozen log or the snapshot file, whichever way the path is written", () => {
    expect(() => configFromEnv({ BEELINE_SAMPLE_JOURNAL: "data/sample-change.csv" })).toThrow(/BEELINE_SAMPLE_JOURNAL.*BEELINE_SAMPLE_CHANGES/);
    expect(() => configFromEnv({ BEELINE_SAMPLE_JOURNAL: "./data/../data/sample-state.csv" })).toThrow(/BEELINE_SAMPLE_JOURNAL.*BEELINE_SAMPLE_STATE/);
    expect(() => configFromEnv({ BEELINE_SAMPLE_JOURNAL: "data/elsewhere.csv", BEELINE_SAMPLE_CHANGES: "data/elsewhere.csv" })).toThrow(/BEELINE_SAMPLE_CHANGES/);
    expect(configFromEnv({}).sampleJournalPath).not.toBe(configFromEnv({}).sampleChangesPath);
  });
});
