/**
 * The combobox (beeline-wn2): one text box with a list of choices under it,
 * for every field that offers known values. The rules — which options a
 * query shows, what each key does — are in combobox-model.ts; this element
 * draws them and talks to the page. WAI-ARIA's combobox pattern with list
 * autocomplete: the box is `role="combobox"`, the list a `listbox` of
 * `option`s, and the highlighted one is named by `aria-activedescendant`,
 * so focus never leaves the box.
 *
 * Two ways to supply the choices:
 *  - `options`, a fixed list, filtered as the person types and shown whole
 *    when the box is empty or holds one of them. The server draws these as
 *    a <datalist> (components/combobox.tsx), which is the whole control
 *    without scripting; this element reads them out of it when it starts.
 *  - `search`, a function from what is typed to options, for lists too long
 *    to send with the page (the taxon picker's). The list opens only once
 *    something is typed.
 *
 *  - `src`, the address of a list the server holds (`/suggestions/<kind>.json`,
 *    src/app/suggestions.ts), fetched once when the box first takes focus and
 *    searched here with the same word matching, so a page carries none of it
 *    (beeline-td4v). It behaves as a search, listing nothing until something
 *    is typed, and says when the list is on its way or did not come, with a
 *    button to ask again. The server draws a plain box with no datalist, which
 *    is all there is without scripting; a failed load leaves that box.
 *
 * Two ways to use a choice:
 *  - by default a pick fills the box, which submits under `name` with its
 *    form: a field.
 *  - `clear-on-pick` empties the box instead, and the page acts on the
 *    `pick` event's option: a picker.
 *
 * `free` lets text that is no option stand and submit; without it Enter
 * takes only a highlighted option, and the box turns off the computer's own
 * help with typing (autocorrect, spelling, suggested words): what is typed
 * only searches the list, and on a Mac the suggestions replaced half a genus
 * with an English word that matched nothing (`Colle` became `colleges`,
 * GitHub #316). Events, all bubbling: `pick` (detail: the
 * option) and `cancel` (Escape).
 */
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from "lit";
import { afterReset, filterOptions, indexLoaded, keyAction, searchLoaded, type IndexedOption, type ComboboxOption } from "./combobox-model.js";
import { loadSuggestions } from "./suggestions.js";
import { messagesFor } from "../messages/index.js";

const m = messagesFor(null);
let lists = 0;
/** The gap between the box and its list, and the least kept between the list and the window's edge, in pixels. */
const GAP = 2;
const EDGE = 16;
/** Room below the box, in pixels, that keeps the list below even when it needs more: about seven options. */
const FAIR_ROOM = 192;

export class BeelineCombobox extends LitElement {
  static properties = {
    name: {},
    value: {},
    inputId: { attribute: "input-id" },
    label: {},
    placeholder: {},
    type: {},
    disabled: { type: Boolean },
    autofocus: { type: Boolean },
    free: { type: Boolean },
    clearOnPick: { type: Boolean, attribute: "clear-on-pick" },
    emptyText: { attribute: "empty-text" },
    src: {},
    options: { attribute: false },
    search: { attribute: false },
    renderOption: { attribute: false },
    renderFooter: { attribute: false },
    loadState: { state: true },
    query: { state: true },
    open: { state: true },
    active: { state: true },
  };
  declare name: string;
  declare value: string;
  declare inputId: string;
  /** The box's name for a screen reader, where the page gives it no <label>. A placeholder is not one. */
  declare label: string;
  declare placeholder: string;
  declare type: string;
  declare disabled: boolean;
  declare autofocus: boolean;
  declare free: boolean;
  declare clearOnPick: boolean;
  declare emptyText: string;
  /** Where the list is fetched from, once, when the box first takes focus; empty for a list given another way. */
  declare src: string;
  /** The `src` list: not asked for yet, on its way, failed, or here. */
  declare loadState: "idle" | "pending" | "failed" | "ready";
  #loaded: IndexedOption[] = [];
  declare options: ComboboxOption[];
  declare search: ((query: string) => ComboboxOption[]) | undefined;
  declare renderOption: ((option: ComboboxOption) => TemplateResult | string) | undefined;
  declare renderFooter: (() => TemplateResult) | undefined;
  declare query: string;
  declare open: boolean;
  declare active: number;
  /** What the box held when it was focused: what a second Escape puts back. */
  #initial = "";
  /** The chevron opened the list: show every choice, whatever is typed, until the next keystroke. */
  #all = false;
  /** Closes the list a moment after focus leaves the combobox; cancelled if focus comes back first. */
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The form this box is in, whose reset puts the box back as it was drawn (beeline-u7r7). */
  #form: HTMLFormElement | null = null;
  /**
   * The form's own reset restores the input's `value` attribute, which the
   * drawn input carries for it; this puts what the element holds in step, and
   * closes the list, so the box and its suggestions agree.
   */
  #onReset = () => {
    Object.assign(this, afterReset(this.value));
    this.#all = false;
  };
  readonly #listId = `combobox-${++lists}`;

  constructor() {
    super();
    this.name = "";
    this.value = "";
    this.inputId = "";
    this.label = "";
    this.placeholder = "";
    this.type = "text";
    this.disabled = false;
    this.autofocus = false;
    this.free = false;
    this.clearOnPick = false;
    this.emptyText = m.combobox.noMatches;
    this.src = "";
    this.loadState = "idle";
    this.options = [];
    this.search = undefined;
    this.renderOption = undefined;
    this.renderFooter = undefined;
    this.query = "";
    this.open = false;
    this.active = -1;
  }

  override createRenderRoot() {
    return this; // light DOM, by convention for all islands
  }

  /**
   * Take over the fallback the server drew — a plain <input> with a
   * <datalist> — keeping its id (which its <label for> names), its name,
   * value and choices, and then remove it, since this element draws the box
   * itself. Only before the first render: the fallback exists only then, and
   * an element moved later is connected again with its own box inside,
   * which this must not take for the fallback, nor reset what was typed.
   */
  override connectedCallback() {
    if (!this.hasUpdated) {
      const input = this.querySelector<HTMLInputElement>(":scope input");
      if (input !== null) {
        this.inputId ||= input.id;
        this.name ||= input.name;
        this.value ||= input.value;
        this.placeholder ||= input.placeholder;
        const list = this.querySelector<HTMLDataListElement>(":scope datalist");
        if (list !== null && this.options.length === 0) {
          this.options = Array.from(list.options, (o) => ({
            value: o.value,
            ...(o.dataset.label ? { label: o.dataset.label } : {}),
            ...(o.label && o.label !== o.value ? { note: o.label } : {}),
          }));
        }
        this.replaceChildren();
      }
      this.query = this.value;
    }
    super.connectedCallback();
    this.#form = this.closest("form");
    this.#form?.addEventListener("reset", this.#onReset);
    // Moved while its list was open: disconnecting took the listeners that
    // keep the list placed, and Lit does not draw again on its own.
    if (this.hasUpdated) this.requestUpdate();
  }

  override disconnectedCallback() {
    clearTimeout(this.#closeTimer);
    this.#listen(false);
    this.#form?.removeEventListener("reset", this.#onReset);
    this.#form = null;
    super.disconnectedCallback();
  }

  /**
   * Place the list against the window (GitHub #495). Left to the stylesheet,
   * the list hangs under the box inside whatever holds it, and a table that
   * scrolls sideways cuts off whatever reaches past its bottom: on Identify
   * specimens the last row's list was searched and drawn but never seen. As
   * the flag menus are placed (menus.ts), and again on scroll and resize
   * while open, since a fixed box does not move with the page.
   *
   * The side is chosen once, when the list opens, and kept until it closes:
   * a search list changes length with every letter, and choosing again each
   * time made it jump from one side of the box to the other. Below unless it
   * neither fits there nor has a fair amount of room, and there is more room
   * above. Only the options scroll; what is under them (the taxon picker's
   * bycatch box and Ecdysis status) stays in sight. The room is what the
   * visual viewport shows, so on a phone the keyboard does not count as room.
   */
  #place = () => {
    const input = this.querySelector<HTMLInputElement>("input[role=combobox]");
    const panel = this.querySelector<HTMLElement>(":scope .combobox-panel");
    if (input === null || panel === null) return;
    const style = panel.style;
    // Measured at its natural height, which loses the options' scroll
    // offset, so it is put back afterwards.
    const list = panel.querySelector<HTMLElement>(":scope > ul");
    const scrolled = list?.scrollTop ?? 0;
    // The panel itself scrolls only in a window too short for even its footer.
    const panelScrolled = panel.scrollTop;
    style.top = style.bottom = style.left = style.maxHeight = "";
    const box = input.getBoundingClientRect();
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    const view = window.visualViewport;
    const viewTop = view?.offsetTop ?? 0;
    const viewBottom = view !== null && view !== undefined ? view.offsetTop + view.height : height;
    style.minWidth = `${box.width}px`;
    const below = viewBottom - box.bottom - GAP - EDGE;
    const above = box.top - viewTop - GAP - EDGE;
    const own = panel.getBoundingClientRect();
    this.#side ??= own.height <= below || below >= FAIR_ROOM || below >= above ? "below" : "above";
    if (this.#side === "below") {
      style.top = `${box.bottom + GAP}px`;
      style.maxHeight = `${Math.max(below, 0)}px`;
    } else {
      style.bottom = `${height - box.top + GAP}px`;
      style.maxHeight = `${Math.max(above, 0)}px`;
    }
    style.left = `${Math.max(EDGE, Math.min(box.left, width - own.width - EDGE))}px`;
    if (list !== null) list.scrollTop = scrolled;
    panel.scrollTop = panelScrolled;
  };
  /** The side of the box the open list was placed on; null while it is closed. */
  #side: "below" | "above" | null = null;

  /**
   * A scroll anywhere but in the list itself moves the box, so the list
   * follows. Capture, so a scroll inside a table's sideways-scrolling wrapper
   * counts too; scrolling the list does not move its box.
   */
  #onScroll = (e: Event) => {
    if (e.target instanceof Element && e.target.closest(".combobox-panel") !== null) return;
    this.#place();
  };

  /** Turn on or off the listeners that keep the open list placed. */
  #listen(on: boolean) {
    if (on === this.#placing) return;
    this.#placing = on;
    const view = window.visualViewport;
    if (on) {
      document.addEventListener("scroll", this.#onScroll, { capture: true, passive: true });
      window.addEventListener("resize", this.#place);
      // A phone's keyboard opening or closing resizes the visual viewport
      // alone, and panning a zoomed page scrolls it without scrolling the document.
      view?.addEventListener("resize", this.#place);
      view?.addEventListener("scroll", this.#place);
    } else {
      document.removeEventListener("scroll", this.#onScroll, true);
      window.removeEventListener("resize", this.#place);
      view?.removeEventListener("resize", this.#place);
      view?.removeEventListener("scroll", this.#place);
    }
  }
  /** Whether the listeners that keep the list placed are on. */
  #placing = false;

  override updated(changed: PropertyValues<this>) {
    const panel = this.querySelector<HTMLElement>(":scope .combobox-panel");
    if (panel === null) {
      this.#side = null;
      this.#listen(false);
      return;
    }
    this.#place();
    // Only while connected: an update queued before the element was removed
    // still runs, and would leave these listeners on the page for good.
    this.#listen(this.isConnected);
    // The options can be more than fit: keep the highlighted one in sight as
    // the arrow keys move it, and only then, since other redraws (an Ecdysis
    // answer arriving) must not undo the person's own scrolling.
    if (changed.has("active")) panel.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  override firstUpdated() {
    if (this.autofocus) this.querySelector("input")?.focus();
  }

  /** The options shown for what is in the box now. */
  #shown(): ComboboxOption[] {
    if (this.src !== "") return this.query.trim() === "" ? [] : searchLoaded(this.#loaded, this.query);
    if (this.search !== undefined) return this.query.trim() === "" ? [] : this.search(this.query);
    return this.#all ? [...this.options] : filterOptions(this.options, this.query);
  }

  /**
   * Whether the panel is drawn: open, and for a search once something is
   * typed, whether or not it matched (then it says so); for a fixed list
   * while it has choices to show.
   */
  #panelShown(shown: ComboboxOption[]): boolean {
    if (!this.open) return false;
    return this.#searching ? this.query.trim() !== "" : shown.length > 0 || this.renderFooter !== undefined;
  }

  /** Whether the list opens only once something is typed: a `search`, or a list fetched from `src`. */
  get #searching(): boolean {
    return this.search !== undefined || this.src !== "";
  }

  /** Fetch the `src` list if it has not come: when the box takes focus, and when Try again is pressed. */
  #load() {
    if (this.src === "" || this.loadState === "pending" || this.loadState === "ready") return;
    this.loadState = "pending";
    const src = this.src;
    loadSuggestions(src).then(
      (list) => {
        // An answer for an address the box no longer names is dropped, and the
        // state cleared so the next focus asks for the current one.
        if (src !== this.src) return void (this.loadState = "idle");
        this.#loaded = indexLoaded(list);
        this.loadState = "ready";
      },
      () => {
        this.loadState = src === this.src ? "failed" : "idle";
      },
    );
  }

  /** Open the list, highlighting the option the box holds, if any. */
  #openList(shown: ComboboxOption[]) {
    this.open = true;
    const at = shown.findIndex((o) => o.value === this.query);
    this.active = at >= 0 ? at : -1;
  }

  #pick(option: ComboboxOption) {
    this.query = this.clearOnPick ? "" : option.value;
    this.open = false;
    this.active = -1;
    this.dispatchEvent(new CustomEvent<ComboboxOption>("pick", { detail: option, bubbles: true }));
  }

  #key(e: KeyboardEvent, shown: ComboboxOption[]) {
    if (!this.open && e.key === "ArrowDown" && shown.length > 0) {
      e.preventDefault();
      this.#openList(shown);
      if (this.active < 0 && !e.altKey) this.active = 0;
      return;
    }
    // Tab goes on into a control under the open list: the footer, or Try again.
    const footer = (this.renderFooter !== undefined || (this.src !== "" && this.loadState === "failed" && shown.length === 0)) && this.#panelShown(shown);
    const r = keyAction({ open: this.open, active: this.active, count: shown.length, free: this.free, footer }, e.key, e.altKey, e.shiftKey);
    // An Escape that closed the list or put text back was used here. One that
    // found the list closed and the box as it was focused did nothing, so it
    // is left to whatever holds the box: a column menu closes on it.
    const idle = e.key === "Escape" && !this.#panelShown(shown) && this.query === (this.clearOnPick ? "" : this.#initial);
    if (r.prevent && !idle) e.preventDefault();
    const option = r.pick ? shown[this.active] : undefined;
    this.open = r.open;
    this.active = r.active;
    if (option !== undefined) this.#pick(option);
    if (r.revert || (r.cancel && this.clearOnPick)) this.query = this.clearOnPick ? "" : this.#initial;
    if (r.cancel) this.dispatchEvent(new CustomEvent("cancel", { bubbles: true }));
  }

  /** What the panel says while the `src` list is on its way or has failed. */
  #loadStatus() {
    if (this.loadState === "failed") {
      return html`<p class="meta" role="status">
        ${m.combobox.loadFailed}
        <button
          type="button"
          class="button outlined"
          @mousedown=${(e: Event) => {
            // A click with the mouse keeps focus in the box, where the keys work.
            e.preventDefault();
          }}
          @click=${() => {
            // Also what Enter and Space on the focused button fire. The button
            // goes when the load starts, so focus goes back to the box, which
            // keeps the list open.
            this.#load();
            this.querySelector("input")?.focus();
          }}
        >
          ${m.combobox.retry}
        </button>
      </p>`;
    }
    return html`<p class="meta" role="status">${m.combobox.loading}</p>`;
  }

  override render() {
    const shown = this.#shown();
    const showPanel = this.#panelShown(shown);
    const activeId = this.open && this.active >= 0 && this.active < shown.length ? `${this.#listId}-${this.active}` : nothing;
    // The list closes when focus leaves the whole combobox, not the box
    // alone: a control under the list (the taxon picker's bycatch box) can
    // take focus, by Tab or because clicking its label focuses it, and
    // closing then removed the very control being used (beeline-4wx3).
    // The delay lets a click land before the list goes; focus coming back
    // within it cancels the close.
    return html`<div
      class="combobox"
      @focusin=${() => clearTimeout(this.#closeTimer)}
      @focusout=${(e: FocusEvent) => {
        if (e.relatedTarget instanceof Node && this.contains(e.relatedTarget)) return;
        clearTimeout(this.#closeTimer);
        this.#closeTimer = setTimeout(() => (this.open = false), 150);
      }}
    >
      <input
        id=${this.inputId || nothing}
        name=${this.name || nothing}
        type=${this.type}
        role="combobox"
        aria-label=${this.label || nothing}
        aria-autocomplete="list"
        aria-expanded=${showPanel ? "true" : "false"}
        aria-controls=${showPanel && shown.length > 0 ? this.#listId : nothing}
        aria-activedescendant=${activeId}
        autocomplete="off"
        autocorrect=${this.free ? nothing : "off"}
        autocapitalize=${this.free ? nothing : "off"}
        spellcheck=${this.free ? nothing : "false"}
        writingsuggestions=${this.free ? nothing : "false"}
        value=${this.value || nothing}
        .value=${this.query}
        placeholder=${this.placeholder || nothing}
        ?disabled=${this.disabled}
        @input=${(e: InputEvent) => {
          this.query = (e.target as HTMLInputElement).value;
          this.#all = false;
          this.open = true;
          // A search highlights its first match, so Enter takes it; a free box
          // keeps nothing highlighted, so Enter submits what was typed.
          this.active = this.#searching && !this.free ? 0 : -1;
        }}
        @focus=${() => {
          this.#initial = this.query;
          // A fixed list opens on focus, so its choices are seen before
          // anything is typed; a search waits for a query.
          if (!this.#searching) this.#openList(shown);
          else this.open = true;
          this.#load();
        }}
        @click=${() => {
          if (!this.open && !this.#searching) this.#openList(shown);
        }}
        @keydown=${(e: KeyboardEvent) => this.#key(e, shown)}
      />
      ${!this.#searching
        ? html`<button
            type="button"
            class="combobox-toggle"
            tabindex="-1"
            aria-label=${m.combobox.toggle}
            aria-controls=${this.#listId}
            aria-expanded=${showPanel ? "true" : "false"}
            ?disabled=${this.disabled}
            @mousedown=${(e: Event) => {
              // Keep focus in the box, which is where the keys work. Whether
              // a list is showing is read first, since focusing the box opens
              // it, and by what is drawn: typing that matches nothing leaves
              // the list open with nothing in it.
              e.preventDefault();
              const wasOpen = this.#panelShown(this.#shown());
              this.querySelector("input")?.focus();
              this.#all = !wasOpen;
              if (wasOpen) this.open = false;
              else this.#openList([...this.options]);
              // #all is not a reactive property, and `open` may not have
              // changed (typing had opened an empty list), so ask for the redraw.
              this.requestUpdate();
            }}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" width="16" height="16" class="icon icon-small" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
            </svg>
          </button>`
        : nothing}
      ${showPanel
        ? html`<div
            class="combobox-panel"
            @change=${() => {
              // A control under the list changed what the list shows: send
              // focus back to the box, so typing goes on refining the search.
              this.querySelector<HTMLInputElement>("input[role=combobox]")?.focus();
            }}
          >
            ${shown.length === 0 && this.src !== "" && this.loadState !== "ready"
              ? this.#loadStatus()
              : shown.length === 0
              ? this.emptyText === ""
                ? nothing
                : html`<p class="meta">${this.emptyText}</p>`
              : html`<ul role="listbox" id=${this.#listId}>
                  ${shown.map(
                    (o, i) => html`<li
                      role="option"
                      id=${`${this.#listId}-${i}`}
                      aria-selected=${i === this.active ? "true" : "false"}
                      @mousedown=${(e: Event) => {
                        e.preventDefault();
                        this.#pick(o);
                      }}
                    >
                      ${this.renderOption !== undefined ? this.renderOption(o) : html`<span>${o.label ?? o.value}</span>`}
                      ${o.note !== undefined && this.renderOption === undefined ? html`<span class="meta">${o.note}</span>` : nothing}
                    </li>`,
                  )}
                </ul>`}
            ${this.renderFooter !== undefined ? this.renderFooter() : nothing}
          </div>`
        : nothing}
    </div>`;
  }
}
customElements.define("beeline-combobox", BeelineCombobox);
