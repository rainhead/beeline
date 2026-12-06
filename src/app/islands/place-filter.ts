/**
 * The Place box in a listing's column menu (beeline-y2ic): a text box that
 * suggests places as someone types (`/suggestions/places.json`, built for the
 * reader), and says what the one picked is beside the text, so that a pick
 * filters by exactly that place and typed words stay a word match.
 *
 * - A state, county or locality is sent as its kind (`place_kind`) with the
 *   text the list filled in; the server reads the text back into the place
 *   (`placeExact`, src/app/listings.ts).
 * - A named area is sent as its key (`area`, the filter the Areas page already
 *   links to) and the text is left out of the address: the page names the area
 *   in the box when it is drawn.
 *
 * Only while the box holds exactly the picked text, or the text the page was
 * drawn with, does anything go along, so editing after a pick (and putting it
 * back with Escape) can never send the kind or key of a different place, nor
 * lose the page's own. Written parallel to the Taxon box (./taxon-filter.ts
 * on its branch), which sends `taxon_rank` the same way.
 *
 * Server-drawn fallback: a plain <input> that this element takes over, as the
 * combobox does. Without scripting the box is that text box.
 */
import { html, LitElement } from "lit";
import type { ComboboxOption } from "./combobox-model.js";
import "./combobox.js";

/** What goes with a text: the kind of place, or the area's key. */
interface Pick {
  text: string;
  kind: string;
  area: string;
}

export class PlaceFilterBox extends LitElement {
  static properties = {
    src: {},
    kindName: { attribute: "kind-name" },
    areaName: { attribute: "area-name" },
    pickedKind: { attribute: "picked-kind" },
    pickedArea: { attribute: "picked-area" },
    inputId: { attribute: "input-id" },
    name: {},
    initial: {},
  };
  declare src: string;
  /** The parameters a pick's kind and an area's key go under. */
  declare kindName: string;
  declare areaName: string;
  /** What the address held when the page was drawn, with the text the box then showed. */
  declare pickedKind: string;
  declare pickedArea: string;
  declare inputId: string;
  declare name: string;
  declare initial: string;
  #page: Pick = { text: "", kind: "", area: "" };
  #pick: Pick | null = null;

  constructor() {
    super();
    this.src = "";
    this.kindName = "place_kind";
    this.areaName = "area";
    this.pickedKind = "";
    this.pickedArea = "";
    this.inputId = "";
    this.name = "";
    this.initial = "";
  }

  override createRenderRoot() {
    return this; // light DOM, by convention for all islands
  }

  override connectedCallback() {
    if (!this.hasUpdated) {
      const input = this.querySelector<HTMLInputElement>(":scope input");
      if (input !== null) {
        this.inputId ||= input.id;
        this.name ||= input.name;
        this.initial ||= input.value;
        this.replaceChildren();
      }
      this.#page = { text: this.initial, kind: this.pickedKind, area: this.pickedArea };
    }
    super.connectedCallback();
    this.closest("form")?.addEventListener("formdata", this.#onFormData);
  }

  override disconnectedCallback() {
    this.closest("form")?.removeEventListener("formdata", this.#onFormData);
    super.disconnectedCallback();
  }

  #boxText(): string {
    return this.querySelector<HTMLInputElement>("input[role=combobox]")?.value ?? this.initial;
  }

  /** What the box's text means: the last pick's while the text is still what was picked, else the page's own while it is what the page showed, else nothing. */
  #meaning(text = this.#boxText()): Pick {
    if (this.#pick !== null && text === this.#pick.text) return this.#pick;
    if (text === this.#page.text) return this.#page;
    return { text, kind: "", area: "" };
  }

  /** Read at the last moment, so a text put back by Escape is judged as the box holds it. */
  readonly #onFormData = (e: FormDataEvent) => {
    const { kind, area } = this.#meaning();
    e.formData.set(this.kindName, area === "" ? kind : "");
    e.formData.set(this.areaName, area);
    // An area is the address by its key; its name in the box is not a place to search.
    if (area !== "" && this.#meaning().text !== "") e.formData.delete(this.name);
  };

  override render() {
    return html`<beeline-combobox
      free
      input-id=${this.inputId}
      name=${this.name}
      value=${this.initial}
      src=${this.src}
      @pick=${(e: CustomEvent<ComboboxOption>) => {
        const o = e.detail;
        this.#pick = { text: o.value, kind: o.kind === "area" ? "" : (o.kind ?? "locality"), area: o.kind === "area" ? (o.key ?? "") : "" };
      }}
    ></beeline-combobox>`;
  }
}
customElements.define("place-filter-box", PlaceFilterBox);
