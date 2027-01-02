/**
 * Whether this page holds words its reader typed and has not sent. Signing
 * out loses them, so the account menu asks first.
 */

/** Drafts the comment boxes keep for this tab (`draft-store.ts` in the widget,
 *  and the same store relayed out of a mock's frame). */
const DRAFT_KEYS = ['cfw:draft:', 'cw-frame-draft:'];

function keptDrafts(session: Pick<Storage, 'length' | 'key' | 'getItem'>): boolean {
  for (let i = 0; i < session.length; i++) {
    const key = session.key(i) ?? '';
    if (DRAFT_KEYS.some((p) => key.startsWith(p)) && session.getItem(key)) return true;
  }
  return false;
}

/** Every open root on the page: the document and each shadow root in it. */
function* roots(root: Document | ShadowRoot): Generator<Document | ShadowRoot> {
  yield root;
  for (const el of root.querySelectorAll('*')) if (el.shadowRoot) yield* roots(el.shadowRoot);
}

/** A rich composer keeps its words in the textarea it covers, so the boxes
 *  are all there is to read. One a page fills with saved words says so with
 *  `defaultValue`. */
function typed(root: Document | ShadowRoot): boolean {
  for (const t of root.querySelectorAll('textarea')) {
    if (!t.readOnly && !t.disabled && t.value.trim() && t.value !== t.defaultValue) return true;
  }
  for (const i of root.querySelectorAll<HTMLInputElement>('input.thread-answer-input')) {
    if (i.value.trim()) return true;
  }
  return false;
}

export function pageHasUnsent(
  doc: Document = document,
  session: () => Storage = () => sessionStorage,
): boolean {
  try {
    if (keptDrafts(session())) return true;
  } catch {
    // Storage a browser blocks holds no draft.
  }
  for (const root of roots(doc)) if (typed(root)) return true;
  return false;
}
