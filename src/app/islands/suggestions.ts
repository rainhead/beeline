/**
 * Loads the list a combobox offers from the server (its `src` attribute,
 * beeline-td4v): one fetch per address for the life of the page, shared by
 * every box that names it. A failed load is forgotten, so asking again
 * tries again; a loaded list is kept. The routes are in src/app/suggestions.ts.
 */
import type { ComboboxOption } from "./combobox-model.js";

const loads = new Map<string, Promise<ComboboxOption[]>>();

export function loadSuggestions(src: string): Promise<ComboboxOption[]> {
  let load = loads.get(src);
  if (load === undefined) {
    load = fetch(src, { credentials: "same-origin" })
      .then((r) => {
        if (!r.ok) throw new Error(`${src}: ${r.status}`);
        return r.json() as Promise<ComboboxOption[]>;
      })
      .catch((err: unknown) => {
        loads.delete(src);
        throw err;
      });
    loads.set(src, load);
  }
  return load;
}
