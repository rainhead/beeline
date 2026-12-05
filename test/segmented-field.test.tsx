import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { SegmentedField } from "../src/app/views/components/index.js";

const out = String(
  <SegmentedField
    name="labels"
    label="Labels"
    value="waiting"
    options={[
      ["any", "Any"],
      ["waiting", "Waiting"],
      ["printed", "Printed"],
    ]}
    hint="A hint"
  />,
);

describe("SegmentedField", () => {
  it("is a fieldset with a legend, a radio per option with the form's value, and the current one checked", () => {
    expect(out).toContain('<fieldset class="field segmented-field"><legend>Labels</legend>');
    expect([...out.matchAll(/<input type="radio" name="labels" value="([a-z]+)"( checked="")?\/>/g)].map((m) => [m[1], m[2] !== undefined])).toEqual([
      ["any", false],
      ["waiting", true],
      ["printed", false],
    ]);
    expect(out).toContain("</label>");
    expect(out).toContain('<p class="field-hint">A hint</p>');
  });

  it("checks nothing when the value is none of the options", () => {
    expect(String(<SegmentedField name="x" label="X" value="" options={[["a", "A"]]} />)).not.toContain("checked");
  });

  it("hides the radio with opacity, never display: none, which would take it out of the keyboard's reach", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const rule = css.match(/\.segmented input\[type="radio"\] \{[^}]*\}/)![0];
    expect(rule).toContain("opacity: 0");
    expect(rule).not.toContain("display: none");
  });
});
