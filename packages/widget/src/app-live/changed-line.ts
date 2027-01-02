/**
 * "This page changed." with a Reload button, for a reader whose page is not
 * reloaded under them. It stands at the top left: the widget's buttons are at
 * the bottom right, and its comment and edit banners at the top centre, or
 * along the bottom on a phone.
 */

const ATTR = 'data-cw-page-changed';

const CSS = `
:host{all:initial;position:fixed!important;top:max(8px,env(safe-area-inset-top));
  left:max(8px,env(safe-area-inset-left));z-index:2147483000;pointer-events:auto!important}
.line{display:flex;align-items:center;gap:4px;padding:0 4px 0 14px;border-radius:10px;
  background:#fff;color:#1b1f23;border:1px solid #d0d7de;box-shadow:0 2px 8px rgba(18,38,63,.16);
  font:14px/1.3 system-ui,sans-serif;white-space:nowrap}
button{all:unset;box-sizing:border-box;min-height:44px;padding:0 10px;display:flex;
  align-items:center;color:#1f6feb;font-weight:600;cursor:pointer;border-radius:8px}
button:focus-visible{outline:2px solid #1f6feb;outline-offset:-4px}
`;

/** Draw the line, once however often it is asked for. */
export function showChanged(document: Document, reload: () => void): void {
  if (document.querySelector(`[${ATTR}]`)) return;
  const host = document.createElement('div');
  host.setAttribute(ATTR, '');
  // The widget's own chrome: a comment is never placed on it.
  host.setAttribute('data-feedback-widget', '');
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = CSS;
  const line = document.createElement('div');
  line.className = 'line';
  line.setAttribute('role', 'status');
  const words = document.createElement('span');
  words.textContent = 'This page changed.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Reload';
  button.addEventListener('click', reload);
  line.append(words, button);
  root.append(style, line);
  document.body.append(host);
}

export function hideChanged(document: Document): void {
  document.querySelector(`[${ATTR}]`)?.remove();
}
