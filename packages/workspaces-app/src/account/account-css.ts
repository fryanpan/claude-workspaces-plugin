/**
 * The account chip's and menu's own styles, inside `<cw-account>`'s shadow
 * root, because the pages it stands on share no stylesheet. Colors come from
 * whichever set of names the page has: the app's, the list's (`--home-*`), or
 * a mock's bar (`--cw-bar-*`).
 */
export const ACCOUNT_CSS = `
:host{
--a-fg:var(--fg,var(--home-fg,var(--cw-bar-fg,CanvasText)));
--a-soft:var(--fg-muted,var(--home-fg-soft,var(--cw-bar-fg-soft,CanvasText)));
--a-bg:var(--bg-panel,var(--home-card-bg,var(--cw-bar-bg,Canvas)));
--a-hover:var(--bg-hover,var(--home-subtle-bg,var(--cw-bar-bg,Canvas)));
--a-line:var(--border,var(--home-control-line,var(--cw-bar-line,CanvasText)));
--a-error:var(--red,var(--home-open-fg,var(--cw-bar-fg,CanvasText)));
color:var(--a-fg);font:13px/1.5 system-ui,-apple-system,sans-serif}
*{box-sizing:border-box}
.me{display:flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;
border:1px solid var(--a-line);border-radius:50%;background:var(--a-hover);color:var(--a-fg);
font:700 12px/1 system-ui,-apple-system,sans-serif;letter-spacing:.02em;cursor:pointer;
user-select:none;-webkit-user-select:none}
.me svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round}
.menu{display:flex;flex-direction:column;gap:8px;min-height:104px;text-align:left;
letter-spacing:normal;text-transform:none;white-space:normal;overflow-wrap:anywhere}
.menu.float{position:fixed;z-index:2147483647;width:min(280px,calc(100vw - 16px));padding:12px 14px;
border:1px solid var(--a-line);border-radius:8px;background:var(--a-bg);
box-shadow:0 10px 28px color-mix(in srgb,CanvasText 18%,transparent)}
.menu.hidden{display:none}
.board-me-row{margin:0;font-size:13px}
.board-me-row b{font-weight:600}
.board-me-note{color:var(--a-soft)}
.board-me-error{color:var(--a-error)}
.board-me-actions{display:flex;flex-wrap:wrap;gap:8px}
.board-me-action{display:inline-flex;align-items:center;min-height:36px;padding:6px 12px;
font:600 13px/1.4 system-ui,-apple-system,sans-serif;color:var(--a-fg);text-decoration:none;
background:var(--a-bg);border:1px solid var(--a-line);border-radius:8px;cursor:pointer}
.board-me-action:hover{background:var(--a-hover)}
.board-me-action:disabled{color:var(--a-soft);cursor:default}
`;
