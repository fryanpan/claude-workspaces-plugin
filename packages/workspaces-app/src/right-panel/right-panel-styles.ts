/**
 * The right panel's strip and module frames (`right-panel.ts`), drawn inside
 * the lead chat layer's shadow root beside the chat's own styles. Close and
 * "Show both" are the chat's round icon buttons (`.lc-icon`), 36px wide and
 * 44px on a phone's sheet, 8px apart so a tap meant for one never lands on
 * the other. The strip is the same height on every page, so Close sits at
 * the same height under every top bar.
 */
export const RIGHT_PANEL_STYLES = `
.rp-head { flex: none; display: flex; align-items: center; gap: 8px; height: 44px; padding: 0 4px 0 6px; border-bottom: 1px solid var(--border, #d1d5da); }
.rp-tabs { flex: 1; min-width: 0; display: flex; align-items: stretch; align-self: stretch; gap: 2px; }
.rp-tab { position: relative; display: inline-flex; align-items: center; gap: 6px; min-width: 0; padding: 0 10px; border: 0; background: none; color: var(--fg-muted, #57606a); font: inherit; font-size: 13.5px; font-weight: 600; white-space: nowrap; cursor: pointer; }
.rp-tab svg { flex: none; width: 16px; height: 16px; }
.rp-tab:hover { color: var(--fg, #1b1f23); }
.rp-tab[aria-selected="true"] { color: var(--fg, #1b1f23); }
.rp-tab[aria-selected="true"]::after { content: ""; position: absolute; left: 10px; right: 10px; bottom: -1px; height: 2px; border-radius: 2px; background: var(--accent, #2e7dd7); }
.rp-tab:focus-visible { outline: 2px solid var(--accent, #2e7dd7); outline-offset: -2px; }
.rp-n { min-width: 18px; padding: 1px 5px; box-sizing: border-box; border-radius: 9px; background: var(--bg-hover, #eaeef2); color: var(--fg-muted, #57606a); font-size: 11px; font-weight: 500; text-align: center; }
.rp-n[hidden] { display: none; }
.rp-only .rp-tab { cursor: default; color: var(--fg, #1b1f23); }
.rp-only .rp-tab::after { display: none; }
.rp-stacked .rp-tab { color: var(--fg, #1b1f23); }
.rp-icon { width: 36px; height: 36px; }
.rp-icon[hidden] { display: none; }
.rp-icon svg { width: 18px; height: 18px; }
.rp-split[aria-pressed="true"] { color: var(--accent, #2e7dd7); }
.lc-pane.lc-sheet .rp-head { height: 52px; }
.lc-pane.lc-sheet .rp-icon { width: 44px; height: 44px; }
.lc-pane.lc-sheet .rp-tab { flex: 1 1 0; justify-content: center; }
.rp-mod { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
.rp-mod[hidden] { display: none; }
.rp-mod-head { display: none; }
.rp-stacked .rp-mod + .rp-mod:not([hidden]) { border-top: 1px solid var(--border, #d1d5da); }
.rp-stacked .rp-mod-head { flex: none; display: flex; align-items: center; height: 28px; padding: 0 16px; font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--fg-muted, #57606a); background: var(--bg-panel, #f6f8fa); }
.rp-mod > slot { display: contents; }
`;
