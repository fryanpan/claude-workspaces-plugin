/**
 * The one row of floating controls at the bottom of the editor pane.
 *
 * It holds the plan gate's Approve float (plan-gate.ts). It held a second,
 * Review, until 2026-11-09, which is why it is a row: the stylesheet places
 * the ROW rather than any one button, and whichever float mounts first
 * creates it.
 */
export function floatDock(anchor: Element): HTMLElement {
  for (const child of Array.from(anchor.children)) {
    if (child instanceof HTMLElement && child.classList.contains('doc-floats')) return child;
  }
  const dock = document.createElement('div');
  dock.className = 'doc-floats';
  anchor.append(dock);
  mirrorDockState(dock);
  return dock;
}

/** On `<body>` while a float in the dock is showing. */
export const FLOAT_SHOWN_CLASS = 'plan-float-shown';
/** On `<body>` while the dock is seated in the comment column. */
export const FLOAT_IN_MARGIN_CLASS = 'plan-float-in-margin';

/**
 * Two classes on `<body>` say what the dock is doing, for the rules elsewhere
 * on the page that make room for it (the transcript's runway, the voice
 * button's lift).
 *
 * Those rules were `:has()` selectors on `body` and `#editor-pane`, and a
 * `:has()` on an ancestor is re-checked on every node inserted anywhere under
 * it. At 1180x820 that re-styled ~3,500 elements up to five times per
 * keystroke in the doc editor, ~11 ms of a ~40 ms key. One observer on this
 * small row replaces them: it fires when a float shows or hides and when the
 * row moves into the column, and on nothing the editor does.
 */
function mirrorDockState(dock: HTMLElement): void {
  const sync = (): void => {
    const shown = dock.querySelector('.plan-float:not([hidden])') !== null;
    const body = dock.ownerDocument.body;
    body.classList.toggle(FLOAT_SHOWN_CLASS, shown);
    body.classList.toggle(FLOAT_IN_MARGIN_CLASS, shown && dock.classList.contains('is-floating'));
  };
  if (typeof MutationObserver === 'function') {
    new MutationObserver(sync).observe(dock, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'hidden'],
    });
  }
  sync();
}
