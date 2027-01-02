/**
 * Whether the reader has something on the page a reload would take: a comment
 * being placed or written, an edit or a voice note in progress, the app's own
 * voice (`app-voice-entry.ts`), a field of the app's they changed, a frame
 * inside the page that has the focus, which may hold anything, or a page whose
 * own script objects to being left.
 */

type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLElement;

/** What the widget shows while the reader is in the middle of something. */
const WIDGET_BUSY = '.composer,.cw-edit-banner,.voice-active';
const WIDGET = 'claude-feedback-widget';

/** What a control holds, or null for something that is not one. */
function holds(el: EventTarget | undefined): string | null {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox' || el.type === 'radio') return String(el.checked);
    return el.value;
  }
  if (el instanceof HTMLTextAreaElement) return el.value;
  if (el instanceof HTMLSelectElement) {
    return [...el.options].map((o) => (o.selected ? '1' : '0')).join('');
  }
  return el instanceof HTMLElement && el.isContentEditable ? el.textContent : null;
}

/** What a control held before anybody touched it, by the page's own markup. */
function began(el: EventTarget | undefined): string {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox' || el.type === 'radio') return String(el.defaultChecked);
    return el.defaultValue;
  }
  if (el instanceof HTMLTextAreaElement) return el.defaultValue;
  if (el instanceof HTMLSelectElement) {
    return [...el.options].map((o) => (o.defaultSelected ? '1' : '0')).join('');
  }
  return '';
}

/** A page script that objects to an unload would stop a reload with the
 *  browser's own dialog, so it is asked first. */
function pageObjects(window: Window): boolean {
  let ev: BeforeUnloadEvent;
  try {
    ev = window.document.createEvent('BeforeUnloadEvent') as BeforeUnloadEvent;
  } catch {
    return false;
  }
  ev.initEvent('beforeunload', false, true);
  window.dispatchEvent(ev);
  return ev.defaultPrevented || (typeof ev.returnValue === 'string' && ev.returnValue !== '');
}

/** Start noticing what the reader changes; the answer is whether any of it is
 *  still there. Only the reader's own events count, not a script's. */
export function watchReader(window: Window & typeof globalThis): () => boolean {
  const { document } = window;
  const before = new WeakMap<EventTarget, string>();
  const changed = new Set<Control>();
  // A control inside a shadow root, the widget's included, is the first node
  // of the event's path and not its target.
  const control = (ev: Event): EventTarget | undefined => ev.composedPath()[0];
  const note = (ev: Event): void => {
    const el = control(ev);
    const now = holds(el);
    if (el && now !== null && !before.has(el)) before.set(el, now);
  };
  const edit = (ev: Event): void => {
    const el = control(ev);
    if (!ev.isTrusted || !el || holds(el) === null) return;
    if (!before.has(el)) before.set(el, began(el));
    changed.add(el as Control);
  };
  for (const type of ['focusin', 'pointerdown']) document.addEventListener(type, note, true);
  for (const type of ['input', 'change']) document.addEventListener(type, edit, true);
  return () => {
    for (const el of changed) {
      if (!el.isConnected) changed.delete(el);
      else if (holds(el) !== before.get(el)) return true;
    }
    const talking = (window as { cwAppVoiceBusy?: unknown }).cwAppVoiceBusy;
    if (typeof talking === 'function' && talking()) return true;
    const widget = document.querySelector<HTMLElement & { feedbackMode?: boolean }>(WIDGET);
    if (widget?.feedbackMode || widget?.shadowRoot?.querySelector(WIDGET_BUSY)) return true;
    if (document.activeElement instanceof window.HTMLIFrameElement) return true;
    return pageObjects(window);
  };
}
