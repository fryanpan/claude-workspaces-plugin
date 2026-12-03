/**
 * The @ list: type @ in any comment box on a board and pick a member, an
 * agent or the whole team (the tags design, part 1).
 *
 * A pick writes `@Name ` into the words, as typing would. On send each poster
 * asks `mentionsField(text)` for the ids whose `@Name` is in the words and
 * posts them as `mentions`; the server keeps those still somebody on the
 * board (`resolveMentions`). A tag the writer deleted is not sent, and one
 * typed out in full without the list counts the same as one picked.
 *
 * Works on both shapes a composer has: the Tiptap editor once its chunk has
 * landed, and the plain textarea before then (`CaretAccess`).
 */
import { api, currentWorkspaceId } from './doc-path.ts';

export interface MentionTarget {
  id: string;
  kind: 'person' | 'agent' | 'team';
  name: string;
  lead?: true;
}

/** How the list reads and writes the box it is attached to. */
export interface CaretAccess {
  before: () => string;
  replace: (n: number, text: string) => void;
  rect: () => DOMRect | null;
}

/** The most rows the list shows; more scroll. */
export const MENTION_LIST_ROWS = 6;
const ROSTER_TTL_MS = 5 * 60_000;
const QUERY = /(?:^|\s)@([^\s@]{0,30})$/u;

const rosters = new Map<string, { at: number; list: Promise<MentionTarget[]> }>();
/** The same lists once they have arrived, for the synchronous read at send. */
const loaded = new Map<string, MentionTarget[]>();

/** The board's @ list, fetched once and kept for a few minutes. */
export function loadMentionTargets(workspaceId: string): Promise<MentionTarget[]> {
  const hit = rosters.get(workspaceId);
  if (hit && Date.now() - hit.at < ROSTER_TTL_MS) return hit.list;
  const list = fetch(api('mentions', workspaceId), { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<{ targets?: MentionTarget[] }>) : { targets: [] }))
    .then((b) => (Array.isArray(b.targets) ? b.targets : []))
    .then((targets) => {
      loaded.set(workspaceId, targets);
      return targets;
    })
    .catch(() => [] as MentionTarget[]);
  rosters.set(workspaceId, { at: Date.now(), list });
  return list;
}

/** Test seam: forget every fetched list. */
export function resetMentionTargets(): void {
  rosters.clear();
  loaded.clear();
}

const tagName = (t: MentionTarget): string => (t.kind === 'team' ? 'all' : t.name);

/**
 * The ids this comment's words tag: every `@Name` that is somebody on the
 * board's @ list, matched whole and longest name first, so `@Riverbend Helper`
 * is the agent and not a person called Riverbend. Read at send time by every
 * comment post, which is why it takes the words rather than the box: the
 * words are what each poster already holds.
 */
export function mentionsIn(text: string, workspaceId = currentWorkspaceId()): string[] | undefined {
  const list = workspaceId ? loaded.get(workspaceId) : undefined;
  if (!list || !text.includes('@')) return undefined;
  const lower = text.toLowerCase();
  const ids: string[] = [];
  const taken: Array<[number, number]> = [];
  for (const t of [...list].sort((a, b) => tagName(b).length - tagName(a).length)) {
    const needle = `@${tagName(t).toLowerCase()}`;
    let at = lower.indexOf(needle);
    while (at !== -1) {
      const end = at + needle.length;
      const whole = !/[\p{L}\p{N}_]/u.test(lower[end] ?? ' ');
      const before = at === 0 || /\s|[(>]/.test(lower[at - 1] ?? ' ');
      const overlaps = taken.some(([a, b]) => at < b && end > a);
      if (whole && before && !overlaps) {
        taken.push([at, end]);
        if (!ids.includes(t.id)) ids.push(t.id);
      }
      at = lower.indexOf(needle, end);
    }
  }
  return ids.length > 0 ? ids : undefined;
}

/** `{ mentions }` for a post body, or nothing when the words tag nobody. */
export function mentionsField(text: string, workspaceId?: string | null): { mentions?: string[] } {
  const ids = mentionsIn(text, workspaceId === undefined ? currentWorkspaceId() : workspaceId);
  return ids ? { mentions: ids } : {};
}

/** The targets a query matches: any word of the name starting with it.
 *  People and the team first, then agents with the lead first. */
export function matchTargets(all: readonly MentionTarget[], query: string): MentionTarget[] {
  const q = query.toLowerCase();
  const hit = all.filter((t) =>
    t.name
      .toLowerCase()
      .split(/\s+/)
      .some((w) => w.startsWith(q)),
  );
  const people = hit.filter((t) => t.kind !== 'agent');
  const agents = hit.filter((t) => t.kind === 'agent');
  agents.sort((a, b) => Number(Boolean(b.lead)) - Number(Boolean(a.lead)));
  return [...people, ...agents];
}

interface Open {
  ta: HTMLTextAreaElement;
  caret: CaretAccess;
  query: string;
  items: MentionTarget[];
  idx: number;
}

let listEl: HTMLElement | null = null;
let open: Open | null = null;

function list(): HTMLElement {
  if (listEl?.isConnected) return listEl;
  const el = document.createElement('div');
  el.className = 'mention-list';
  el.setAttribute('role', 'listbox');
  el.hidden = true;
  // Keep the caret in the box while a row is clicked.
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('click', (e) => {
    const b = (e.target as Element | null)?.closest<HTMLElement>('[data-pick]');
    const t = open?.items.find((i) => i.id === b?.dataset.pick);
    if (t) pick(t);
  });
  document.body.append(el);
  listEl = el;
  return el;
}

export function closeMentionList(): void {
  open = null;
  if (listEl) listEl.hidden = true;
}

function initial(t: MentionTarget): string {
  return t.kind === 'team' ? '@' : (t.name.trim()[0] ?? '?').toUpperCase();
}

function render(): void {
  if (!open) return;
  const el = list();
  el.replaceChildren();
  let group = '';
  open.items.forEach((t, k) => {
    const label = t.kind === 'agent' ? 'Agents' : 'People';
    if (label !== group) {
      group = label;
      const g = document.createElement('div');
      g.className = 'mention-list-group';
      g.textContent = label;
      el.append(g);
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mention-list-item';
    b.setAttribute('role', 'option');
    b.dataset.pick = t.id;
    b.setAttribute('aria-selected', String(k === open?.idx));
    const av = document.createElement('span');
    av.className = 'mention-list-av';
    av.dataset.kind = t.kind;
    av.textContent = initial(t);
    const name = document.createElement('span');
    name.className = 'mention-list-name';
    name.textContent = t.kind === 'team' ? 'all' : t.name;
    const note = document.createElement('span');
    note.className = 'mention-list-note';
    note.textContent = t.kind === 'team' ? 'Everyone' : t.lead ? 'Lead' : '';
    b.append(av, name, note);
    el.append(b);
  });
  el.hidden = false;
  place(el, open);
  el.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}

/** Over the caret on a wide page; across the box and above it on a narrow
 *  one, where the keyboard owns the bottom of the screen. */
function place(el: HTMLElement, o: Open): void {
  const box = (o.ta.closest('.md-composer') ?? o.ta).getBoundingClientRect();
  if (window.innerWidth <= 1100) {
    el.style.left = `${box.left}px`;
    el.style.width = `${box.width}px`;
    el.style.top = '';
    el.style.bottom = `${window.innerHeight - box.top + 4}px`;
    return;
  }
  const rc = o.caret.rect() ?? box;
  el.style.width = '';
  // Decide the side on the list's TALLEST size and pin the edge nearest the
  // caret, so narrowing the list as the reader types never moves it.
  const tallest = MENTION_LIST_ROWS * 40 + 2 * 22 + 8;
  // Above the line when it fits, so the list never covers the box's own
  // Send / Comment button under it; below only when the box is near the top.
  const below = rc.top - 4 - tallest < 0 && rc.bottom + 4 + tallest < window.innerHeight;
  if (below) {
    el.style.bottom = '';
    el.style.top = `${rc.bottom + 4}px`;
  } else {
    el.style.top = '';
    el.style.bottom = `${window.innerHeight - rc.top + 4}px`;
  }
  el.style.left = `${Math.max(4, Math.min(rc.left, window.innerWidth - el.offsetWidth - 4))}px`;
}

function pick(t: MentionTarget): void {
  if (!open) return;
  const { caret, query } = open;
  closeMentionList();
  caret.replace(query.length + 1, `@${tagName(t)} `);
}

/** Look at the text before the caret and open, move or close the list. */
async function check(ta: HTMLTextAreaElement, caret: CaretAccess, workspaceId: string) {
  const m = QUERY.exec(caret.before());
  if (!m) {
    if (open?.ta === ta) closeMentionList();
    return;
  }
  const query = m[1] ?? '';
  const all = await loadMentionTargets(workspaceId);
  // The reader may have typed on while the list loaded.
  const now = QUERY.exec(caret.before());
  if (!now || (now[1] ?? '') !== query) return;
  const items = matchTargets(
    all.map((t) => (t.kind === 'team' ? { ...t, name: 'all' } : t)),
    query,
  );
  if (items.length === 0) {
    if (open?.ta === ta) closeMentionList();
    return;
  }
  const idx = open?.ta === ta ? Math.min(open.idx, items.length - 1) : 0;
  open = { ta, caret, query, items, idx };
  render();
}

/**
 * Give a comment box an @ list. `host` is the element whose keys the list
 * intercepts first (the composer's wrapper), so Enter picks a row rather than
 * sending or breaking the line.
 */
export function attachMentionPicker(
  ta: HTMLTextAreaElement,
  host: HTMLElement,
  caret: CaretAccess,
  workspaceId: string,
): void {
  ta.addEventListener('input', () => void check(ta, caret, workspaceId));
  host.addEventListener(
    'keydown',
    (e) => {
      if (!open || open.ta !== ta || e.isComposing) return;
      const o = open;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        o.idx = (o.idx + (e.key === 'ArrowDown' ? 1 : -1) + o.items.length) % o.items.length;
        render();
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        const t = o.items[o.idx];
        if (t) pick(t);
      } else if (e.key === 'Escape') {
        closeMentionList();
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
  host.addEventListener('focusout', () => {
    setTimeout(() => {
      if (open?.ta === ta && !host.contains(document.activeElement)) closeMentionList();
    }, 150);
  });
}
