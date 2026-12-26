import type {
  ComponentHostApi,
  ComponentSource,
  RichTextHandle,
  SourceRange,
  StateHook,
} from '@claude-workspaces/core/mdx-component-runtime';
import {
  COMPONENT_STATE_ID,
  type OwnedStateHook,
  createStateHook,
} from '@claude-workspaces/core/mdx-component-state';
import {
  type ComponentBuild,
  componentBuildOf,
  componentBuildsMap,
  componentInputs,
} from '@claude-workspaces/core/mdx-components';
/**
 * A component tag in a bound `.mdx` doc, drawn live in the page.
 *
 * The server builds each component tag and files the build in the doc's
 * `componentBuilds` map under a key both sides compute from the same blocks
 * (`core/mdx-components.ts`). This finds the tag's key among the editor's
 * `mdx-flow` blocks, imports the bundle the map names from
 * `…/docs/<id>/components/<hash>.js`, and calls its default export on a host
 * element in the page (design decision 2: no frames). It remounts only when
 * the hash changes, so the map moving for another tag leaves this one alone.
 * A failed rebuild keeps the component that drew and shows why under it.
 *
 * Every component bundle carries its own copy of what it imports, so a
 * custom element (`<wa-carousel>`) can arrive a second time when a tag
 * rebuilds. `customElements.define` throws on a name already defined, so it
 * is wrapped once to skip a name the page already has; the element defined
 * first stays.
 *
 * A tag with an `id` gets that id's live state (`core/mdx-component-state.ts`),
 * kept in the doc's Y.Doc so every open page follows a write. A refused write
 * (a read-only page, or one past a limit) shows its reason in the status line.
 *
 * The tag's outermost component is handed the tag's source to read and write
 * (`mdx-component-source.ts`). While it says a person is editing in it, no
 * build mounts; the newest one mounts when it says they have stopped. A change
 * to the doc's file then replaces the tag's block, and the drawing goes on in
 * the new one (`mdx-component-follow.ts`).
 */
import { MDX_FLOW_LANGUAGE } from '@claude-workspaces/core/prose';
import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { docAccessOf, typingAllowed } from './doc-access.ts';
import { api, docIdFromPathOrNull } from './doc-path.ts';
import { UNREADABLE } from './mdx-chart-props.ts';
import { BlockSource } from './mdx-component-source.ts';
import { plotChartOf, renderPlotChart } from './mdx-plot-chart.ts';
import { renderStreetMap, streetMapOf } from './mdx-street-map.ts';

/** Makes the doc's editor on `range` of `source`. The doc page hands it in
 *  (`rich-text/rich-text.ts`): that module builds an editor, whose blocks
 *  import this one. */
export type RichTextMaker = (
  host: HTMLElement,
  source: ComponentSource,
  range: SourceRange,
  opts?: { placeholder?: string; inComment?: true; menuIn?: HTMLElement },
) => RichTextHandle;

export interface ComponentLive {
  ydoc: Y.Doc;
  /** False on a page that may read and may not write. */
  canWrite: boolean;
  /** `…/docs/<id>/components`, no trailing slash. */
  base: string;
  richText?: RichTextMaker;
}

/** The synced docs whose page said they are bound to an `.mdx` file, and
 *  whether that page may write. Only those run components: in a `.md` doc an
 *  `mdx-flow` block is something an editor typed, not a tag the server builds. */
const componentDocs = new WeakMap<Y.Doc, { canWrite: boolean; richText?: RichTextMaker }>();

/** Say whether `ydoc`'s page is an `.mdx` doc, and whether it may write.
 *  Called before the editor is made, since node views read it while it is made. */
export function setComponentDoc(
  ydoc: Y.Doc,
  isMdx: boolean,
  canWrite = true,
  richText?: RichTextMaker,
): void {
  if (isMdx) componentDocs.set(ydoc, { canWrite, richText });
  else componentDocs.delete(ydoc);
}

/** The doc and address a node view's components come from, or null on a
 *  surface that is not a synced `.mdx` doc page. */
export function componentLiveOf(editor: Editor): ComponentLive | null {
  const state = ySyncPluginKey.getState(editor.state) as { doc?: Y.Doc } | undefined;
  const docId = typeof location === 'undefined' ? null : docIdFromPathOrNull(location.pathname);
  const page = state?.doc ? componentDocs.get(state.doc) : undefined;
  if (!state?.doc || !docId || !page) return null;
  return {
    ydoc: state.doc,
    canWrite: page.canWrite,
    base: api(`docs/${encodeURIComponent(docId)}/components`),
    richText: page.richText,
  };
}

/** The build key of the tag `text`, read against the editor's blocks, or
 *  null when the tag is not a component tag. */
export function componentKeyOf(doc: PMNode, text: string): string | null {
  const blocks: string[] = [];
  doc.descendants((n) => {
    if (n.type.name === 'codeBlock' && n.attrs.language === MDX_FLOW_LANGUAGE) {
      blocks.push(n.textContent);
      return false;
    }
    return true;
  });
  return componentInputs(blocks).find((i) => i.tag === text)?.key ?? null;
}

/** A built-in's title, drawn as the block's own card draws it
 *  (`renderMdxSummary`), since a built-in inside a component has no card. */
function titleInto(el: HTMLElement, title: unknown): void {
  if (typeof title !== 'string' || !title) return;
  const head = document.createElement('div');
  head.className = 'mdx-head';
  const words = document.createElement('span');
  words.className = 'mdx-title';
  words.textContent = title;
  head.appendChild(words);
  el.appendChild(head);
}

const BUILTINS: ComponentHostApi = {
  builtins: {
    // Props reach a built-in as values, so none is unreadable.
    PlotChart: (el, props) => {
      titleInto(el, props.title);
      renderPlotChart(
        el,
        plotChartOf(new Map(Object.entries(props).filter(([, v]) => v !== UNREADABLE))),
      );
    },
  },
};

/** The page's built-ins for one mounted bundle: a `<StreetMap>` inside a
 *  component reads its `id`'s live state through the bundle's own hooks. */
function builtinsWith(stateFor: (id: string) => StateHook | undefined): ComponentHostApi {
  return {
    builtins: {
      ...BUILTINS.builtins,
      StreetMap: (el, props) => {
        titleInto(el, props.title);
        renderStreetMap(el, streetMapOf(new Map(Object.entries(props))), stateFor);
      },
    },
  };
}

let redefineTolerated = false;
function tolerateRedefine(): void {
  if (redefineTolerated || typeof customElements === 'undefined') return;
  redefineTolerated = true;
  const define = customElements.define.bind(customElements);
  customElements.define = (name, ctor, options) => {
    if (customElements.get(name)) return;
    define(name, ctor, options);
  };
}

type Loader = (
  url: string,
) => Promise<{ default: (host: HTMLElement, api: ComponentHostApi) => unknown }>;

// The address is a value, so the doc bundle's build cannot fold it into a
// literal it would try to resolve.
let load: Loader = (url) => import(url);

/** How a test hands in its own module loader. The page never calls it. */
export function setComponentLoaderForTest(loader: Loader | null): void {
  load = loader ?? ((url) => import(url));
}

/** What the block's view gives its component. */
export interface ComponentPlace {
  /** The synced text the block shows, or null when it cannot be told. */
  locate: () => Y.XmlText | null;
  /** False once the editor's doc no longer holds the block. */
  inDoc: () => boolean;
  /** Editing in the component went on or off, or it took over or gave back
   *  the block's Edit button. */
  onEditing: () => void;
}

/** The nodes the editor made, by the blocks of the synced doc they show. */
function nodesMade(editor: Editor): ReadonlyMap<unknown, unknown> | undefined {
  const sync = ySyncPluginKey.getState(editor.state) as
    | { binding?: { mapping?: ReadonlyMap<unknown, unknown> } }
    | undefined;
  return sync?.binding?.mapping;
}

/** One tag's live drawing: a host the component draws into, and a status
 *  line for a build that is pending or failed. */
export class ComponentMount {
  readonly host = document.createElement('div');
  readonly status = document.createElement('div');
  private mounted: string | null = null;
  private cleanup: (() => void) | null = null;
  private token = 0;
  private stopObserve: (() => void) | null = null;
  private keyOf: () => string | null = () => null;
  /** The state hooks the mounted bundle was handed, torn down with it. */
  private hooks: OwnedStateHook[] = [];
  /** The text editors the mounted bundle asked for, gone when it is. */
  private editors: RichTextHandle[] = [];
  /** Counts the drawings, so one that is gone can tell. */
  private drawing = 0;
  private readonly source: BlockSource;
  private destroyed = false;
  /** A mount is being taken down or made; `show` waits for it. */
  private busy = false;
  private wasHeld = false;

  constructor(
    private readonly live: ComponentLive,
    private readonly place: ComponentPlace,
  ) {
    this.host.className = 'mdx-live';
    this.status.className = 'mdx-live-status';
    this.status.setAttribute('role', 'status');
    this.status.hidden = true;
    const map = componentBuildsMap(live.ydoc);
    const onChange = () => this.show();
    map.observe(onChange);
    this.source = new BlockSource({
      ydoc: live.ydoc,
      // The page's own answer, then the level the socket was last told.
      canWrite: () => live.canWrite && typingAllowed(docAccessOf(live.ydoc)?.current() ?? null),
      locate: place.locate,
      changed: () => this.editingChanged(),
    });
    // The editor has redrawn the change by the time a microtask runs.
    const onBlocks = (tr: Y.Transaction) => {
      this.source.tell();
      // A block's own text counts too: the sync can swap two blocks of one
      // kind by writing each one's words into the other.
      for (const [type, keys] of tr.changed)
        if (this.source.holds(type) || (keys.has(null) && type instanceof Y.XmlFragment)) {
          queueMicrotask(() => this.checkPlace());
          return;
        }
    };
    const onChanged = (tr: Y.Transaction) => this.source.follow(tr);
    live.ydoc.on('beforeObserverCalls', onChanged);
    live.ydoc.on('afterTransaction', onBlocks);
    this.stopObserve = () => {
      map.unobserve(onChange);
      live.ydoc.off('beforeObserverCalls', onChanged);
      live.ydoc.off('afterTransaction', onBlocks);
    };
  }

  /** A person is editing in the component, so nothing may replace it. */
  get held(): boolean {
    return this.source.editing;
  }

  /** Whether the editor made `node` from the block being edited here. */
  edits(node: PMNode, editor: Editor): boolean {
    const block = this.source.editedBlock;
    return block !== null && nodesMade(editor)?.get(block) === node;
  }

  /** Whether somebody edits here and the editor made `node` from another block
   *  of the synced doc. */
  editsOther(node: PMNode, editor: Editor): boolean {
    if (this.source.editedBlock === null || this.edits(node, editor)) return false;
    return [...(nodesMade(editor)?.values() ?? [])].includes(node);
  }

  /** The component runs the block's Edit button. */
  get ownsEdit(): boolean {
    return this.source.tookButton;
  }

  /** Tell the component the block's Edit or Done was tapped. */
  tapEdit(): void {
    this.source.tap(!this.source.editing);
  }

  private editingChanged(): void {
    if (this.destroyed) return;
    const ended = this.wasHeld && !this.held;
    this.wasHeld = this.held;
    this.place.onEditing();
    if (!ended) return;
    this.show();
    // The text is as it was when this build drew, so no mount follows, and a
    // later one, made for another reason, must not get what was left for it.
    const key = this.keyOf();
    const due = key && componentBuildOf(componentBuildsMap(this.live.ydoc), key)?.hash;
    if (due && due === this.mounted) this.source.dropResume();
  }

  /** Draw the component again when the block became another one under it. */
  private checkPlace(): void {
    if (this.destroyed || !this.source.moved()) return;
    this.busy = true;
    this.release();
    this.busy = false;
    this.mounted = null;
    this.show();
  }

  /**
   * Follow the build filed under the tag's key. The key is asked for again on
   * every change to the map, since an edit to the doc's imports moves it
   * without touching this tag's text; and once more after the editor has
   * finished building its view, which a node view is made in the middle of.
   */
  follow(keyOf: () => string | null): void {
    this.keyOf = keyOf;
    this.show();
    queueMicrotask(() => this.show());
  }

  private show(): void {
    if (this.destroyed || this.held || this.busy) return;
    const key = this.keyOf();
    if (key === null) return;
    const build = componentBuildOf(componentBuildsMap(this.live.ydoc), key);
    this.say(build);
    if (build?.hash && build.hash !== this.mounted) void this.mount(build.hash);
  }

  private say(build: ComponentBuild | undefined): void {
    const text = build?.error ?? (build?.hash || this.mounted ? '' : 'Building…');
    this.status.textContent = text;
    this.status.hidden = text === '';
    this.status.classList.toggle('is-error', build?.error !== undefined);
    this.status.classList.remove('is-refused');
  }

  private async mount(hash: string): Promise<void> {
    const mine = ++this.token;
    tolerateRedefine();
    let mod: Awaited<ReturnType<Loader>>;
    try {
      mod = await load(new URL(`${this.live.base}/${hash}.js`, location.href).href);
    } catch (err) {
      if (mine === this.token) this.fail(err);
      return;
    }
    // Editing that began during the load holds this build too; `show` asks
    // for the newest one when it ends.
    if (mine !== this.token || this.held) return;
    this.busy = true;
    let drew = false;
    try {
      this.release();
      const stateFor = (id: string) => this.stateFor(id);
      const drawing = this.drawing;
      const out = mod.default(this.host, {
        ...builtinsWith(stateFor),
        state: stateFor,
        source: () => (drawing === this.drawing ? this.sourceFor() : undefined),
      });
      if (typeof out === 'function') this.cleanup = out as () => void;
      this.mounted = hash;
      this.say(componentBuildOf(componentBuildsMap(this.live.ydoc), this.keyOf() ?? ''));
      drew = true;
    } catch (err) {
      // The drawing before this one is gone, so its build may mount again.
      this.mounted = null;
      this.closeSource();
      this.fail(err);
    }
    this.busy = false;
    if (drew) this.show();
  }

  /** The tag's source for the component mounting now, with the doc's editor
   *  on it where the page has one. */
  private sourceFor(): ComponentSource | undefined {
    const source = this.source.open();
    const make = this.live.richText;
    if (!source || !make) return source;
    const drawing = this.drawing;
    source.richText = (host, range, opts) => {
      // A drawing that is gone has nothing left to take an editor down.
      if (drawing !== this.drawing) return { focus: () => {}, destroy: () => {} };
      const handle = make(host, source, range, opts);
      this.editors.push(handle);
      return handle;
    };
    return source;
  }

  /** A live state hook for `id`, whose refused writes say why in the status
   *  line and whose next accepted write clears that. */
  private stateFor(id: string): StateHook | undefined {
    if (!COMPONENT_STATE_ID.test(id)) return undefined;
    const hook = createStateHook(this.live.ydoc, id, { canWrite: this.live.canWrite });
    this.hooks.push(hook);
    const report = (out: ReturnType<StateHook['set']>) => {
      if (out.ok) {
        if (this.status.classList.contains('is-refused')) {
          this.status.classList.remove('is-refused', 'is-error');
          this.status.textContent = '';
          this.status.hidden = true;
        }
      } else {
        this.status.textContent = out.error;
        this.status.hidden = false;
        this.status.classList.add('is-error', 'is-refused');
      }
      return out;
    };
    return {
      canWrite: hook.canWrite,
      get: (path) => hook.get(path),
      set: (path, value) => report(hook.set(path, value)),
      push: (path, value) => report(hook.push(path, value)),
      delete: (path) => report(hook.delete(path)),
      on: (fn) => hook.on(fn),
    };
  }

  /** Run the mounted bundle's cleanup and drop its state listeners. The
   *  source closes last, so a cleanup can still write what it was holding. */
  private release(): void {
    const { cleanup } = this;
    this.cleanup = null;
    try {
      cleanup?.();
    } catch (err) {
      // The next drawing is not this one's to stop.
      console.error('[component] a cleanup threw', err);
    }
    this.closeSource();
    for (const h of this.hooks.splice(0)) h.dispose();
  }

  /** Take down the editors a drawing asked for, then its source. */
  private closeSource(): void {
    this.drawing++;
    // A second `destroy` does nothing.
    for (const e of this.editors.splice(0)) e.destroy();
    this.source.close();
  }

  private fail(err: unknown): void {
    this.status.textContent = err instanceof Error ? err.message : String(err);
    this.status.hidden = false;
    this.status.classList.remove('is-refused');
    this.status.classList.add('is-error');
  }

  destroy(): void {
    this.destroyed = true;
    this.token++;
    this.stopObserve?.();
    // A cleanup may still save what it held as the page closes. In a block
    // somebody just deleted, that write would bring the block back.
    if (!this.place.inDoc()) this.source.close();
    this.release();
    this.source.destroy();
  }
}
