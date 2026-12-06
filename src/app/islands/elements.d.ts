// Custom-element tags the server may emit. Each island registered in
// index.ts gets a row here so JSX knows the tag (attributes stay stringly —
// islands read attributes, never JSX props).
import "hono/jsx";

declare module "hono/jsx" {
  namespace JSX {
    interface IntrinsicElements {
      "demo-counter": { class?: string };
      "determine-grid": Record<string, never>;
      "place-filter-box": { src?: string; "kind-name"?: string; "area-name"?: string; "place-name"?: string; "also-place"?: string; "area-shown"?: string; "picked-kind"?: string; "picked-area"?: string; class?: string; children?: unknown };
      "taxon-filter-box": { "rank-name"?: string; picked?: string; class?: string; children?: unknown };
      "beeline-combobox": { free?: string; src?: string; class?: string; children?: unknown };
    }
  }
}
