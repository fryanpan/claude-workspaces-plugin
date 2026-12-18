/**
 * The side panel for a shared sketch: who else is here, the tools (move the
 * map, draw, straight line, erase, undo, redo), the highlighter colours,
 * and the layers with their strokes. Each layer has a button that copies a
 * link to it. A stroke's row selects it and fits the map to it; only the
 * selected stroke (picked here or on the map) shows its Link and Erase
 * buttons, so a long list is one control per row.
 *
 * Plain DOM with native buttons, checkboxes and inputs, so it works on any
 * page and inherits the host's type and theme. Every rule names a
 * `cw-sketch` class. It redraws on every change to the model or the view,
 * keeping a layer name being typed and which layers are open.
 */
import type { SketchTarget } from './sketch-link.ts';
import type { SketchTool, SketchView } from './sketch-maplibre.ts';
import {
  HIGHLIGHTER_OBSERVABLE10_NO_RED,
  type SketchModel,
  type SketchStroke,
} from './sketch-model.ts';

/** Someone else in the room, as the presence client reports them. */
export interface SketchPerson {
  id: string;
  name: string;
}

export interface SketchPanelOptions {
  model: SketchModel;
  view: SketchView;
  /** Highlighter colours. Default `HIGHLIGHTER_OBSERVABLE10_NO_RED`. */
  palette?: readonly string[];
  /** A name per palette colour, read aloud and shown on hover. */
  paletteNames?: readonly string[];
  /** The address a copied link holds. `sketchLink(location.href, t)` fits. */
  linkFor: (target: SketchTarget) => string;
  /** The app kit's `connectPresence` handle fits. */
  presence?: { onChange(fn: (here: SketchPerson[]) => void): () => void };
  /** Default `navigator.clipboard.writeText`. */
  copy?: (text: string) => Promise<void> | void;
}

const DEFAULT_NAMES = ['Blue', 'Yellow', 'Green', 'Purple', 'Pink'];

const TOOLS: Array<[SketchTool, string]> = [
  ['pan', 'Move map'],
  ['freehand', 'Draw'],
  ['line', 'Line'],
  ['eraser', 'Erase'],
];

const CSS = [
  '.cw-sketch{display:flex;flex-direction:column;gap:.75em;font-size:.875em}',
  '.cw-sketch h3{font-size:1em;margin:0 0 .35em}',
  '.cw-sketch-row{display:flex;flex-wrap:wrap;gap:.35em;align-items:center}',
  '.cw-sketch button{font:inherit;padding:.3em .6em;border:1px solid #c4c9d1;border-radius:6px;background:#fff;cursor:pointer}',
  '.cw-sketch button[aria-pressed=true]{background:#e8eefc;border-color:#4269d0}',
  '.cw-sketch button:disabled{opacity:.45;cursor:default}',
  '.cw-sketch-swatch{width:1.9em;height:1.9em;padding:0!important;border-radius:50%!important}',
  '.cw-sketch-swatch[aria-pressed=true]{outline:2px solid #1f2937;outline-offset:2px}',
  '.cw-sketch-people{display:flex;gap:.3em;flex-wrap:wrap}',
  '.cw-sketch-person{display:inline-flex;align-items:center;justify-content:center;width:1.9em;height:1.9em;border-radius:50%;background:#e5e7eb;font-weight:600}',
  '.cw-sketch-layers{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.5em}',
  '.cw-sketch-layer-head{display:flex;gap:.35em;align-items:center}',
  '.cw-sketch-layer-head input[type=text]{flex:1;min-width:0;font:inherit;padding:.2em .4em}',
  '.cw-sketch-strokes{list-style:none;margin:.35em 0 0;padding:0 0 0 1.5em;display:flex;flex-direction:column;gap:.25em;max-height:14em;overflow:auto}',
  '.cw-sketch-stroke{display:flex;gap:.35em;align-items:center}',
  '.cw-sketch-dot{width:.8em;height:.8em;border-radius:50%;flex:none}',
  '.cw-sketch .cw-sketch-pick{flex:1;display:flex;gap:.45em;align-items:center;text-align:left;border-color:transparent;background:none}',
  '.cw-sketch .cw-sketch-pick[aria-current=true]{border-color:#4269d0;background:#e8eefc}',
  '.cw-sketch-status{min-height:1.2em;color:#4b5563}',
].join('');
const MARK = 'data-cw-sketch-panel';

function ensureStyles(el: HTMLElement): void {
  const doc = el.ownerDocument;
  if (doc.head.querySelector(`style[${MARK}]`)) return;
  const style = doc.createElement('style');
  style.setAttribute(MARK, '');
  style.textContent = CSS;
  doc.head.prepend(style);
}

const initials = (name: string): string =>
  name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('') || '?';

export function mountSketchPanel(el: HTMLElement, opts: SketchPanelOptions): { destroy(): void } {
  const { model, view } = opts;
  const doc = el.ownerDocument;
  const palette = opts.palette?.length ? opts.palette : HIGHLIGHTER_OBSERVABLE10_NO_RED;
  const names = opts.paletteNames ?? (opts.palette ? palette : DEFAULT_NAMES);
  const copy =
    opts.copy ?? ((text: string) => doc.defaultView?.navigator.clipboard.writeText(text));
  const openLayers = new Set<string>();
  let people: SketchPerson[] = [];
  let status = '';

  ensureStyles(el);
  const root = doc.createElement('div');
  root.className = 'cw-sketch';
  el.append(root);

  const h = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Record<string, unknown> = {},
    ...kids: Array<Node | string>
  ): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2), v as EventListener);
      } else if (k === 'className') node.className = String(v);
      else if (k === 'style') node.setAttribute('style', String(v));
      else if (typeof v === 'boolean') {
        if (k === 'checked' || k === 'disabled' || k === 'open') {
          (node as unknown as Record<string, boolean>)[k] = v;
        } else node.setAttribute(k, String(v));
      } else if (v !== undefined) node.setAttribute(k, String(v));
    }
    node.append(...kids);
    return node;
  };

  const copyLink = async (target: SketchTarget, what: string): Promise<void> => {
    try {
      await copy(opts.linkFor(target));
      status = `Link to ${what} copied`;
    } catch {
      status = 'Could not copy the link';
    }
    render();
  };

  const strokeRow = (s: SketchStroke, i: number): HTMLLIElement => {
    const label = `${i + 1}. ${s.createdByName ?? 'Someone'}`;
    const selected = view.selected() === s.id;
    const pick = h(
      'button',
      {
        type: 'button',
        className: 'cw-sketch-pick',
        'aria-label': `Show stroke ${i + 1}`,
        'aria-current': selected,
        onclick: () => {
          view.select(s.id);
          view.fitToStroke(s.id);
        },
      },
      h('i', { className: 'cw-sketch-dot', style: `background:${s.color}` }),
      label,
    );
    if (!selected) return h('li', { className: 'cw-sketch-stroke', 'data-stroke': s.id }, pick);
    return h(
      'li',
      { className: 'cw-sketch-stroke', 'data-stroke': s.id },
      pick,
      h(
        'button',
        {
          type: 'button',
          'aria-label': `Copy link to stroke ${i + 1}`,
          onclick: () => copyLink({ layer: s.layerId, stroke: s.id }, `stroke ${i + 1}`),
        },
        'Link',
      ),
      h(
        'button',
        {
          type: 'button',
          'aria-label': `Erase stroke ${i + 1}`,
          onclick: () => {
            model.deleteStrokes([s.id]);
            view.select(null);
          },
        },
        'Erase',
      ),
    );
  };

  const render = (): void => {
    // Keep a layer name somebody is typing, and where their cursor is.
    const focused = doc.activeElement as HTMLInputElement | null;
    const typing =
      focused && root.contains(focused) && focused.dataset.layerName
        ? {
            id: focused.dataset.layerName,
            value: focused.value,
            at: focused.selectionStart,
          }
        : null;

    const active = view.layerId();
    const layers = model.layers();
    const others = people.filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i);

    const presence = h(
      'section',
      { 'aria-label': 'Who is here' },
      h('h3', {}, others.length ? `Here now (${others.length + 1})` : 'Only you here'),
      h(
        'div',
        { className: 'cw-sketch-people' },
        ...others.map((p) =>
          h(
            'span',
            { className: 'cw-sketch-person', title: p.name, 'aria-label': p.name },
            initials(p.name),
          ),
        ),
      ),
    );

    const tools = h(
      'section',
      { 'aria-label': 'Tools' },
      h(
        'div',
        { className: 'cw-sketch-row' },
        ...TOOLS.map(([t, label]) =>
          h(
            'button',
            { type: 'button', 'aria-pressed': view.tool() === t, onclick: () => view.setTool(t) },
            label,
          ),
        ),
        h(
          'button',
          { type: 'button', disabled: !model.canUndo(), onclick: () => model.undo() },
          'Undo',
        ),
        h(
          'button',
          { type: 'button', disabled: !model.canRedo(), onclick: () => model.redo() },
          'Redo',
        ),
      ),
    );

    const swatches = h(
      'section',
      { 'aria-label': 'Highlighter colour' },
      h(
        'div',
        { className: 'cw-sketch-row' },
        ...palette.map((c, i) =>
          h('button', {
            type: 'button',
            className: 'cw-sketch-swatch',
            style: `background:${c}`,
            title: names[i] ?? c,
            'aria-label': names[i] ?? c,
            'aria-pressed': view.color() === c,
            onclick: () => view.setColor(c),
          }),
        ),
      ),
    );

    const list = h(
      'ul',
      { className: 'cw-sketch-layers' },
      ...layers.map((l) => {
        const strokes = model.strokes(l.id);
        const sel = view.selected();
        if (sel && strokes.some((x) => x.id === sel)) openLayers.add(l.id);
        const details = h(
          'details',
          { open: openLayers.has(l.id) },
          h('summary', {}, `${strokes.length} stroke${strokes.length === 1 ? '' : 's'}`),
          h('ul', { className: 'cw-sketch-strokes' }, ...strokes.map(strokeRow)),
        );
        details.addEventListener('toggle', () => {
          if (details.open) openLayers.add(l.id);
          else openLayers.delete(l.id);
        });
        const name = h('input', {
          type: 'text',
          value: l.name,
          'aria-label': 'Layer name',
          'data-layer-name': l.id,
          onchange: (e: Event) => model.renameLayer(l.id, (e.target as HTMLInputElement).value),
        });
        return h(
          'li',
          { 'data-layer': l.id },
          h(
            'div',
            { className: 'cw-sketch-layer-head' },
            h('input', {
              type: 'radio',
              name: 'cw-sketch-active',
              'aria-label': `Draw on ${l.name}`,
              checked: l.id === active,
              onchange: () => view.setActiveLayer(l.id),
            }),
            h('input', {
              type: 'checkbox',
              'aria-label': `Show ${l.name}`,
              checked: l.visible,
              onchange: (e: Event) =>
                model.setLayerVisible(l.id, (e.target as HTMLInputElement).checked),
            }),
            name,
            h(
              'button',
              {
                type: 'button',
                'aria-label': `Copy link to ${l.name}`,
                onclick: () => copyLink({ layer: l.id }, l.name),
              },
              'Link',
            ),
            h(
              'button',
              {
                type: 'button',
                'aria-label': `Delete ${l.name}`,
                onclick: () => model.deleteLayer(l.id),
              },
              'Delete',
            ),
          ),
          details,
        );
      }),
    );

    const layersSection = h(
      'section',
      { 'aria-label': 'Layers' },
      h('h3', {}, 'Layers'),
      list,
      h(
        'button',
        {
          type: 'button',
          onclick: () =>
            view.setActiveLayer(model.addLayer({ name: `Layer ${layers.length + 1}` })),
        },
        'Add layer',
      ),
    );

    root.replaceChildren(
      presence,
      tools,
      swatches,
      layersSection,
      h('p', { className: 'cw-sketch-status', role: 'status' }, status),
    );

    if (typing) {
      const input = root.querySelector<HTMLInputElement>(`input[data-layer-name="${typing.id}"]`);
      if (input) {
        input.value = typing.value;
        input.focus();
        if (typing.at !== null) input.setSelectionRange(typing.at, typing.at);
      }
    }
  };

  const unsubs = [
    model.observe(render),
    view.onChange(render),
    opts.presence?.onChange((here) => {
      people = here;
      render();
    }),
  ];
  render();

  return {
    destroy() {
      for (const u of unsubs) u?.();
      root.remove();
    },
  };
}
