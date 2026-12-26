/**
 * The JSX runtime every component bundle carries (`cw/jsx-runtime`), and the
 * `render` its entry calls on the doc page.
 *
 * A component is a plain ES module (design decision 10):
 *
 *   export default function mount(el, props, state?, source?) { … return cleanup? }
 *
 * so one file runs in a doc, on an Astro page and on SF Works with no
 * framework. JSX, in the doc's tag and in a component's own `.tsx`, compiles
 * to `jsx()` calls that build DOM at once: `<b>{name}</b>` is an element a
 * component can `append`. A string tag (`<div>`, `<wa-carousel>`) is made with
 * `document.createElement`. A function tag gets a `<div class="mdx-component">`
 * of its own and is called with its props, its children already built as DOM
 * nodes in `props.children`, so a carousel can put each child in a slide. A
 * built-in (`<PlotChart>`) is drawn by the page through `api.builtins`.
 *
 * A function tag with an `id` prop gets that id's live state as its third
 * argument, from `api.state` (`core/mdx-component-state.ts`); two tags with
 * one id share one state. A tag without an id, or a host with no state (an
 * Astro page), gets `undefined`, so a component works without state.
 *
 * The doc tag's outermost function component gets the tag's own source as its
 * fourth argument, from `api.source`. JSX builds children before parents, so
 * a call cannot tell that it is nested; the build marks the outermost tag
 * with a `SOURCE_MARK` prop (`core/mdx-components.ts`), which stops here.
 *
 * Text only ever reaches the DOM as a text node. Nothing here sets
 * `innerHTML` or evaluates a string.
 */

export const Fragment: unique symbol = Symbol.for('cw.fragment');

/** The prop the build puts on the one component handed `api.source`. */
export const SOURCE_MARK = '__cwSource';

/** A tag the page draws itself. */
export interface CwBuiltin {
  readonly $$builtin: string;
}

/** A path into a component's state: `"pins.a.x"` or `["pins", "a", "x"]`.
 *  A list item is named by its index. */
export type StatePath = string | readonly (string | number)[];

/** What a write returns. A refused write changed nothing and says why. */
export type StateWrite = { ok: true } | { ok: false; error: string };

/** A component's live state, shared by every page holding the doc. */
export interface StateHook {
  /** The value at `path`, or the whole state; plain JSON, a copy. */
  get(path?: StatePath): unknown;
  set(path: StatePath, value: unknown): StateWrite;
  /** Append to the list at `path`, making the list if there is none. */
  push(path: StatePath, value: unknown): StateWrite;
  delete(path: StatePath): StateWrite;
  /** Called with the whole state after any change, from this page or
   *  another. Returns the unsubscribe. */
  on(fn: (state: unknown) => void): () => void;
  /** False on a page that may read and may not write. */
  readonly canWrite: boolean;
}

/** A span of a component's source that keeps its place as others type. The
 *  characters just outside it hold its ends, so text inserted at either end
 *  is inside it. Read `from` and `to` each time; they move. */
export interface SourceRange {
  readonly from: number;
  readonly to: number;
  /** True once the tag is gone, or a change to the doc's file left no certain
   *  place for the range. It is then empty, and must not be written to: the
   *  words now there are somebody else's. */
  readonly gone: boolean;
  text(): string;
}

/** One replacement: `insert` in place of `from`..`to` of the current text. */
export interface SourceChange {
  from: number;
  to: number;
  insert: string;
}

/** What a source write returns. A refused write changed nothing. */
export type SourceWrite = { ok: true } | { ok: false; error: string };

/** The doc's file changed while the doc held an edit the file did not have,
 *  and the doc kept the edit. */
export interface FileConflict {
  /** Whether the file's version was saved as a backup. */
  backup: boolean;
}

/** What `richText` puts in its host. */
export interface RichTextHandle {
  focus(): void;
  destroy(): void;
}

/**
 * The doc source of the tag a component was drawn from, handed to the tag's
 * outermost function component on a doc page. Every page holding the doc
 * sees a write as it lands.
 */
export interface ComponentSource {
  /** False on a page that may read and may not write. Read it each time: a
   *  person's access can change while the page is open. */
  readonly canWrite: boolean;
  /** The tag's exact source, as in the `.mdx` file. */
  text(): string;
  /** Called with the new text after each change. `'here'` is a change made
   *  through this component on this page. `changes` says what changed, with
   *  offsets into the text before it. Returns the unsubscribe. */
  on(
    fn: (text: string, by: 'here' | 'elsewhere', changes: readonly SourceChange[]) => void,
  ): () => void;
  /** A live range of the current text; ends past the text are clamped. */
  range(from: number, to: number): SourceRange;
  /** Apply `changes`, whose offsets are all into the current text, as one
   *  transaction and one undo step. Overlapping or out-of-range changes are
   *  refused whole. With `typing`, for a call made at each key, edits within
   *  half a second of each other share one undo step. */
  edit(changes: readonly SourceChange[], opts?: { typing?: boolean }): SourceWrite;
  /** Undo or redo this page's changes made through this component. */
  undo(): void;
  redo(): void;
  /** Take over the board's Edit / Done button: `fn(true)` when a person taps
   *  Edit, `fn(false)` on Done. The button's word follows `setEditing`, so
   *  the component calls that itself. Returns the unregister. */
  onEdit(fn: (on: boolean) => void): () => void;
  /** While editing is on, the board does not remount the component. When it
   *  ends, the newest build mounts and is handed `resume` once. */
  setEditing(on: boolean, resume?: unknown): void;
  /** What the mount before this one gave `setEditing(false, …)`. */
  readonly resume?: unknown;
  /** False while a change has not reached the server, and once the tag is gone. */
  saved(): boolean;
  /** Called at each conflict with the doc's file while this page is open. The
   *  page says so itself; this is for a component that covers the page or
   *  keeps its own record. Not called where the person may not edit the doc.
   *  Returns the unsubscribe. */
  onFileConflict(fn: (conflict: FileConflict) => void): () => void;
  /** Put the doc editor on `range` inside `host`. Absent on a page that has
   *  no doc editor to offer. `inComment` says the range is inside an
   *  MDX comment. `menuIn` is an element of the component's own for the
   *  formatting menu, which is then laid out in it and keeps its room while
   *  hidden; without it the menu is fixed above the text. */
  richText?(
    host: HTMLElement,
    range: SourceRange,
    opts?: { placeholder?: string; inComment?: true; menuIn?: HTMLElement },
  ): RichTextHandle;
}

/** A component's default export. It may return a cleanup; one that returns
 *  nothing is typed `void`, which is why the union names it. */
export type MountFn = (
  el: HTMLElement,
  props: Record<string, unknown>,
  state?: StateHook,
  source?: ComponentSource,
  // biome-ignore lint/suspicious/noConfusingVoidType: an author's mount that returns nothing is a () => void, and must be assignable
) => (() => void) | void;

/** What the page hands a bundle's entry. */
export interface ComponentHostApi {
  builtins: Record<string, (el: HTMLElement, props: Record<string, unknown>) => void>;
  /** The live state for a tag's `id`, or undefined for an id that holds none. */
  state?: (id: string) => StateHook | undefined;
  /** The source of the tag being drawn, for its outermost component. */
  source?: () => ComponentSource | undefined;
}

/** The render in progress: where a component's cleanup goes, and the page's
 *  built-ins. JSX built after `render` returns (in an event handler) has
 *  neither, so its components' cleanups are the component's own business. */
let current: { api: ComponentHostApi; cleanups: Array<() => void> } | null = null;

export function builtin(name: string): CwBuiltin {
  return { $$builtin: name };
}

const isBuiltin = (v: unknown): v is CwBuiltin =>
  typeof v === 'object' && v !== null && typeof (v as CwBuiltin).$$builtin === 'string';

export function jsx(type: unknown, props: Record<string, unknown> | null): Node {
  const p = props ?? {};
  const children = nodesOf(p.children);
  if (type === Fragment) {
    const frag = document.createDocumentFragment();
    frag.append(...children);
    return frag;
  }
  if (isBuiltin(type)) {
    const el = document.createElement('div');
    el.className = 'mdx-component mdx-builtin';
    const draw = current?.api.builtins[type.$$builtin];
    if (draw) draw(el, p);
    else el.textContent = `<${type.$$builtin}> is drawn only in a doc`;
    return el;
  }
  if (typeof type === 'function') {
    const el = document.createElement('div');
    el.className = 'mdx-component';
    const state = typeof p.id === 'string' ? current?.api.state?.(p.id) : undefined;
    const { [SOURCE_MARK]: outermost, ...own } = p;
    const source = outermost === true ? current?.api.source?.() : undefined;
    const out = (type as MountFn)(el, { ...own, children }, state, source);
    if (typeof out === 'function') current?.cleanups.push(out);
    return el;
  }
  const el = document.createElement(String(type));
  for (const [k, value] of Object.entries(p)) setProp(el, k, value);
  el.append(...children);
  return el;
}
export const jsxs = jsx;
export const jsxDEV = jsx;

/**
 * Draw `make()` into `host`, replacing what it held. Returns the cleanup that
 * calls every component's own.
 */
export function render(host: HTMLElement, api: ComponentHostApi, make: () => unknown): () => void {
  const outer = current;
  const cleanups: Array<() => void> = [];
  current = { api, cleanups };
  try {
    host.replaceChildren(...nodesOf(make()));
  } finally {
    current = outer;
  }
  return () => {
    for (const f of cleanups.splice(0)) {
      try {
        f();
      } catch (err) {
        console.error('[component] cleanup threw', err);
      }
    }
  };
}

function nodesOf(v: unknown): Node[] {
  if (v === null || v === undefined || typeof v === 'boolean') return [];
  if (Array.isArray(v)) return v.flatMap(nodesOf);
  if (v instanceof Node) return [v];
  return [document.createTextNode(String(v))];
}

function setProp(el: HTMLElement, key: string, value: unknown): void {
  if (key === 'children' || key === 'key' || value === null || value === undefined) return;
  if (key === 'innerHTML' || key === 'outerHTML' || key === 'dangerouslySetInnerHTML') return;
  if (key === 'ref' && typeof value === 'function') {
    value(el);
    return;
  }
  if (/^on[A-Z]/.test(key) && typeof value === 'function') {
    el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    return;
  }
  const name = key === 'className' ? 'class' : key === 'htmlFor' ? 'for' : key;
  if (name === 'style' && typeof value === 'object') {
    Object.assign(el.style, value);
    return;
  }
  if (value === false) return;
  if (value === true) el.setAttribute(name, '');
  else if (typeof value === 'string' || typeof value === 'number')
    el.setAttribute(name, String(value));
  // An object or array goes to a property of that name: a custom element
  // reads its data there.
  else (el as unknown as Record<string, unknown>)[name] = value;
}
