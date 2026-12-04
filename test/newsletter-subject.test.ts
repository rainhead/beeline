import { describe, expect, it } from "vitest";
import { extraSubject } from "../src/app/newsletter-subject.js";

const extra = (subject: string) => extraSubject(subject, "Weekly communique", "Master Melittology");

describe("what a subject says beyond the standing title", () => {
  it("says nothing for the standing title, in any capitals or cut short", () => {
    expect(extra("[Melittologist] Master Melittologist: Weekly communique")).toBe("");
    expect(extra("[Melittologist] Master Melittologist: weekly communique")).toBe("");
    expect(extra("[Melittologist] Master Melittologist: Weekly communiqu")).toBe("");
  });

  it("keeps an addition before the program's name", () => {
    expect(extra("[Melittologist] CORRECTED Master Melittologist: Weekly communique")).toBe("CORRECTED");
  });

  it("keeps an addition after the name, without its brackets, commas and dashes", () => {
    expect(extra("[Melittologist] Master Melittologist: Weekly communique (special edition)")).toBe("special edition");
    expect(extra("[Melittologist] Master Melittologist: Weekly communique, conference edition with Zoom link")).toBe(
      "conference edition with Zoom link",
    );
    expect(extra("[Melittologist] Master Melittologist: Weekly communique - this is a long one, grab some tea!")).toBe(
      "this is a long one, grab some tea!",
    );
  });

  it("works without a list tag", () => {
    expect(extra("Weekly communique")).toBe("");
    expect(extra("Weekly communique: bees")).toBe("bees");
  });

  it("keeps text before the name that is not the program's name", () => {
    expect(extra("Winter: Weekly communique")).toBe("Winter");
  });

  it("shows a subject without the name whole, less the list tag", () => {
    expect(extra("[Melittologist] Field day moved")).toBe("Field day moved");
  });

  it("takes both from the newsletter, so another program reads the same way", () => {
    expect(extraSubject("[BUZZ] Washington Bee Atlas: BUZZ newsletter", "BUZZ newsletter", "Washington Bee Atlas")).toBe("");
  });
});
