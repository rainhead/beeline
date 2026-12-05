import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { tokensCss } from "../src/app/theme/tokens.js";

/**
 * Quiet text (`--md-sys-color-on-surface-quiet`) is picked to sit just above
 * the WCAG AA ratio of 4.5 to 1 on the hovered table row, so a change of seed,
 * of the share in tokens.ts or of the hover background must not slip under it.
 */

function channel(hex: string, at: number): number {
  const c = parseInt(hex.slice(at, at + 2), 16) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

function ratio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function role(scheme: string, name: string): string {
  const found = new RegExp(`--md-sys-color-${name}: (#[0-9a-f]{6});`).exec(scheme);
  if (!found) throw new Error(`no ${name} in the generated scheme`);
  return found[1]!;
}

describe("quiet text colour", () => {
  const css = tokensCss();
  const [light, dark] = css.split("@media (prefers-color-scheme: dark)") as [string, string];

  it("sits on the hovered table row, which is the surface-variant role", async () => {
    const components = await readFile("src/app/static/components.css", "utf8");
    expect(components).toMatch(/tbody tr:hover \{ background: var\(--md-sys-color-surface-variant\); \}/);
  });

  for (const [name, scheme, expected] of [
    ["light", light, "#6f6256"],
    ["dark", dark, "#c3b2a4"],
  ] as const) {
    it(`keeps 4.5 to 1 on the plain surface and the hovered row in the ${name} theme`, () => {
      const quiet = role(scheme, "on-surface-quiet");
      expect(quiet).toBe(expected);
      expect(ratio(quiet, role(scheme, "surface"))).toBeGreaterThanOrEqual(4.5);
      expect(ratio(quiet, role(scheme, "surface-variant"))).toBeGreaterThanOrEqual(4.5);
    });

    it(`is lighter than on-surface-variant in the ${name} theme`, () => {
      const quiet = role(scheme, "on-surface-quiet");
      const muted = role(scheme, "on-surface-variant");
      expect(ratio(quiet, role(scheme, "surface"))).toBeLessThan(ratio(muted, role(scheme, "surface")));
    });
  }
});
