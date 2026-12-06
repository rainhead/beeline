/**
 * The Taxon box in a listing's column menu (beeline-xngl.1): a text box that
 * suggests taxa as someone types, and sends the one picked as an id beside
 * the text. The id is what filters (the `taxon_id` parameter, exactly that
 * taxon and everything filed under it); the text is only what the box shows,
 * and with no pick it filters by the start of a name, as it always did.
 *
 * The list is the one Identify specimens searches, fetched once per page
 * (`loadTaxa`, determine/picker.ts) and ranked the same way (`searchTaxa`), with
 * bees and bycatch both. The box is the general combobox (./combobox.ts) in its
 * `free` mode, so Enter with nothing highlighted submits the text as typed and
 * Escape behaves as it does on the Collector box. This element adds only the
 * id: it holds the id the page was drawn with and the last pick's, each with its
 * text, and an id goes along only while the box holds exactly its text, so
 * editing the text after a pick (and putting it back with Escape) can never
 * send an id for a different name, nor lose the page's own.
 *
 * Server-drawn fallback: a plain <input> that this element takes over, as the
 * combobox does. Without scripting the box is that text box.
 */
import { html, LitElement } from "lit";
import type { ComboboxOption } from "./combobox-model.js";
import { loadTaxa, nameTemplate, placeOf, type PickerTaxon } from "./determine/picker.js";
import { searchTaxa } from "./determine/taxon-search.js";
import "./combobox.js";
import { messagesFor } from "../messages/index.js";

const m = messagesFor(null);

export class TaxonFilterBox extends LitElement {
  static properties = {
    idName: { attribute: "id-name" },
    picked: {},
    inputId: { attribute: "input-id" },
    name: {},
    initial: {},
    taxa: { state: true },
    failed: { state: true },
    text: { state: true },
  };
  /** The parameter the picked taxon's id goes under. */
  declare idName: string;
  /** The id the page was drawn with (the address held one); empty for none. */
  declare picked: string;
  declare inputId: string;
  declare name: string;
  /** The text the box held when the page was drawn. */
  declare initial: string;
  declare taxa: PickerTaxon[] | null;
  declare failed: boolean;
  /** What the box holds now, as far as this element has been told. */
  declare text: string;
  /** The taxon the page was drawn with and the text its box showed, and the last pick and its text. A text the box holds goes with the id of whichever of the two named it. */
  #page = { id: "", text: "" };
  #pick = { id: "", text: "" };

  constructor() {
    super();
    this.idName = "taxon_id";
    this.picked = "";
    this.inputId = "";
    this.name = "";
    this.initial = "";
    this.taxa = null;
    this.failed = false;
    this.text = "";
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
      this.text = this.initial;
      if (this.picked !== "") this.#page = { id: this.picked, text: this.initial };
    }
    super.connectedCallback();
    this.closest("form")?.addEventListener("formdata", this.#onFormData);
  }

  override disconnectedCallback() {
    this.closest("form")?.removeEventListener("formdata", this.#onFormData);
    super.disconnectedCallback();
  }

  /**
   * The id that goes with what the box holds: that of the last pick while the text is still what was picked, else the
   * page's own while the text is what the page showed (Escape puts it back after another pick), else none.
   */
  #idNow(text = this.#boxText()): string {
    if (this.#pick.id !== "" && text === this.#pick.text) return this.#pick.id;
    return this.#page.id !== "" && text === this.#page.text ? this.#page.id : "";
  }

  #boxText(): string {
    return this.querySelector<HTMLInputElement>("input[role=combobox]")?.value ?? this.text;
  }

  /** Read at the last moment, so a text put back by Escape is judged as the box holds it, not as it was last told. */
  readonly #onFormData = (e: FormDataEvent) => {
    e.formData.set(this.idName, this.#idNow());
  };

  /** Ask for the list when the box is first used, and again if it did not come. */
  #load() {
    if (this.taxa !== null) return;
    this.failed = false;
    loadTaxa().then(
      (list) => (this.taxa = list),
      () => (this.failed = true),
    );
  }

  readonly #search = (query: string): ComboboxOption<PickerTaxon>[] =>
    this.taxa === null ? [] : searchTaxa(this.taxa, query, true).map((t) => ({ value: t.name, data: t }));

  override render() {
    const empty = this.taxa !== null ? m.combobox.noMatches : this.failed ? m.combobox.loadFailed : m.combobox.loading;
    return html`<beeline-combobox
        free
        input-id=${this.inputId}
        name=${this.name}
        value=${this.initial}
        empty-text=${empty}
        .search=${this.#search}
        .renderOption=${(o: ComboboxOption) => {
          const t = o.data as PickerTaxon;
          return html`${nameTemplate(t)} <span class="determine-rank">${t.rank}</span> <span class="meta">${placeOf(t)}</span>`;
        }}
        @focusin=${() => this.#load()}
        @input=${(e: Event) => {
          if (e.target instanceof HTMLInputElement) this.text = e.target.value;
        }}
        @pick=${(e: CustomEvent<ComboboxOption>) => {
          const t = e.detail.data as PickerTaxon;
          this.#pick = { id: String(t.id), text: e.detail.value };
          this.text = e.detail.value;
        }}
      ></beeline-combobox>
      <input type="hidden" name=${this.idName} .value=${this.#idNow(this.text)} />`;
  }
}
customElements.define("taxon-filter-box", TaxonFilterBox);
