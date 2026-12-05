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

  it("ignores accents when it looks for the name, and keeps the accents it leaves", () => {
    expect(extra("[Melittologist] Master Melittologist: Weekly communiqué")).toBe("");
    expect(extra("Weekly communiqué (édition spéciale)")).toBe("édition spéciale");
    expect(extraSubject("Café newsletter, hiver", "Cafe newsletter", "Master Melittology")).toBe("hiver");
  });

  it("finds the cut-short name anywhere, not only at the end", () => {
    expect(extra("[Melittologist] Master Melittologist: Weekly communiqu (special edition)")).toBe("special edition");
    expect(extra("Weekly communiqu - extra")).toBe("extra");
  });

  it("finds the name only as whole words, never inside a longer word", () => {
    expect(extra("Weekly communiquish edition")).toBe("Weekly communiquish edition");
    expect(extra("Biweekly communique")).toBe("Biweekly communique");
    expect(extra("Weekly communiqu (special edition)")).toBe("special edition");
  });

  it("takes brackets off only where one pair wraps everything that is left", () => {
    expect(extra("Weekly communique - conference (Zoom link)")).toBe("conference (Zoom link)");
    expect(extra("Weekly communique (Zoom link) and more (soon)")).toBe("(Zoom link) and more (soon)");
    expect(extra("Weekly communique ((nested))")).toBe("nested");
  });

  it("takes both from the newsletter, so another program reads the same way", () => {
    expect(extraSubject("[BUZZ] Washington Bee Atlas: BUZZ newsletter", "BUZZ newsletter", "Washington Bee Atlas")).toBe("");
  });
});
