/**
 * `/broker` — the owner signs the broker in to Google, and turns each thing
 * agents may do with that account on or off, per board.
 *
 * The frame is `/access`'s (topbar, subnav, main column), so the page reads
 * as one of the owner's settings pages. The Google grant is never on this
 * page: the status read says only whether it is held. "Sign in with Google"
 * asks the server for the consent URL and goes there; Google sends the
 * browser back to `/broker?google=<result>`, which this page reports once.
 *
 * Each switch and each board box writes the verb's whole policy through
 * `PUT /broker/policies/:verb`, keeping the fields this page does not show.
 *
 * Live: `broker.changed` on `/broker/events:stream` re-reads, and a dropped
 * stream re-reads when it reopens (`settings-app.ts`).
 */

export interface BrokerPolicy {
  enabled: boolean;
  perHour: number;
  maxResults?: number;
  recipients?: string[];
  calendars?: string[];
  maxDays?: number;
  boards?: string[];
}

export interface BrokerStatus {
  clientSet: boolean;
  connected: boolean;
  verbs: string[];
  policies: Record<string, { policy: BrokerPolicy } | undefined>;
  tampered: string[];
  boards: Array<{ id: string; name: string }>;
}

export interface BrokerApi {
  read(): Promise<BrokerStatus | null>;
  send(
    path: string,
    method: string,
    body: unknown,
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }>;
}

export interface BrokerPageDeps {
  document: Document;
  location: Pick<Location, 'search'>;
  history: Pick<History, 'replaceState'>;
  api: BrokerApi;
  /** Where "Sign in with Google" goes. */
  go: (url: string) => void;
}

export interface BrokerPageHandle {
  render(): Promise<void>;
  changed(): Promise<void>;
  settled(): Promise<void>;
}

/** What each verb does, in the words the owner reads. */
export const VERB_TEXT: Record<string, { label: string; detail: string }> = {
  'gmail.search_threads': { label: 'Search your mail', detail: 'Finds threads by a Gmail search.' },
  'gmail.get_thread': { label: 'Read a mail thread', detail: 'Reads one thread it was given.' },
  'gmail.create_draft': {
    label: 'Write drafts',
    detail: 'Leaves a draft in your Drafts, to allowed recipients only.',
  },
  'gmail.send_message': { label: 'Send mail', detail: 'Sends as you, to allowed recipients only.' },
  'calendar.list_events': { label: 'Read your calendar', detail: 'Lists events in a window.' },
  'calendar.create_event': {
    label: 'Add calendar events',
    detail: 'Adds an event, inviting allowed people only.',
  },
};

/** The policy a verb starts from when it was never set. */
export function defaultPolicy(verb: string): BrokerPolicy {
  const p: BrokerPolicy = { enabled: false, perHour: 60 };
  if (verb === 'gmail.search_threads') p.maxResults = 25;
  if (verb === 'calendar.list_events') Object.assign(p, { maxResults: 25, maxDays: 31 });
  if (verb.startsWith('calendar.')) p.calendars = ['primary'];
  if (['gmail.create_draft', 'gmail.send_message', 'calendar.create_event'].includes(verb)) {
    p.recipients = [];
  }
  return p;
}

/** What `?google=` came back as, in a sentence. */
export const RESULT_TEXT: Record<string, string> = {
  connected: 'Signed in to Google. Agents can use what you turn on below.',
  denied: 'Google sign-in was cancelled. Nothing changed.',
  'scopes-missing': 'Google left out a permission the broker needs. Sign in again and allow all.',
  'bad-state': 'That sign-in expired or was already used. Press Sign in with Google again.',
  'client-not-set': 'The Google client is not set up yet.',
  'no-refresh-token': 'Google sent no lasting grant. Sign in again.',
  'store-failed': 'Signed in, but the grant could not be saved. Try again.',
};

const BACK =
  '<svg class="settings-rail-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';

export function mountBrokerPage(root: HTMLElement, deps: BrokerPageDeps): BrokerPageHandle {
  const doc = deps.document;
  let data: BrokerStatus | null = null;
  const writes = new Set<Promise<unknown>>();

  const el = (tag: string, cls: string, text?: string): HTMLElement => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  function toast(message: string): void {
    const t = doc.getElementById('settings-toast');
    if (!t) return;
    t.textContent = message;
    t.hidden = false;
    setTimeout(() => {
      t.hidden = true;
    }, 4000);
  }

  function track<T>(p: Promise<T>): Promise<T> {
    writes.add(p);
    void p.finally(() => writes.delete(p));
    return p;
  }

  function chrome(): void {
    root.innerHTML =
      '<div class="settings-shell access-shell">' +
      '<div class="settings-page">' +
      `<header class="settings-topbar"><a class="settings-back" href="/">${BACK}Workspaces</a>` +
      '<h1>Agents on your Google account</h1><cw-account></cw-account></header>' +
      '<div class="settings-body-row">' +
      '<nav class="settings-subnav" aria-label="Sections">' +
      '<a href="#broker-google">Google account</a><a href="#broker-verbs">What agents may do</a>' +
      '</nav>' +
      '<div class="settings-main"><div class="settings-main-inner" id="settings-main">' +
      '<section id="broker-google" class="acc-section broker-section"><h2>Google account</h2>' +
      '<p class="acc-note" id="broker-google-state"></p>' +
      '<button type="button" class="prompt-btn prompt-btn-primary broker-signin" id="broker-signin">Sign in with Google</button>' +
      '</section>' +
      '<section id="broker-verbs" class="acc-section broker-section"><h2>What agents may do</h2>' +
      '<p class="acc-note">Nothing is on until you turn it on. With no board ticked, a switch serves only agents on this machine. Tick a board and it serves that board’s lead instead, and no longer those agents.</p>' +
      '<div id="broker-verb-list" class="broker-verbs"></div>' +
      '</section>' +
      '</div></div></div></div></div>' +
      '<div class="settings-toast" id="settings-toast" role="status" aria-live="polite" hidden></div>';
    doc.getElementById('broker-signin')?.addEventListener('click', () => void signIn());
  }

  async function signIn(): Promise<void> {
    const res = await track(deps.api.send('/broker/google/start', 'POST', {}));
    const url = res.data?.url;
    if (res.ok && typeof url === 'string' && url.startsWith('https://accounts.google.com/')) {
      deps.go(url);
      return;
    }
    const tag = typeof res.data?.error === 'string' ? res.data.error : '';
    toast(RESULT_TEXT[tag] ?? 'Could not start the Google sign-in.');
  }

  function policyOf(verb: string): BrokerPolicy {
    return data?.policies[verb]?.policy ?? defaultPolicy(verb);
  }

  // Writes go out one at a time, each built from the page's own latest
  // state, and the page re-reads only once none is waiting: two boxes ticked
  // quickly must send both boards, not two lists that each miss the other.
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;

  function write(verb: string, change: (p: BrokerPolicy) => BrokerPolicy): void {
    const next = change(policyOf(verb));
    if (data) data = { ...data, policies: { ...data.policies, [verb]: { policy: next } } };
    pending += 1;
    queue = track(
      queue.then(async () => {
        const res = await deps.api.send(`/broker/policies/${verb}`, 'PUT', next);
        if (!res.ok) {
          const said = res.data?.message;
          toast(typeof said === 'string' ? said : 'Could not change that switch.');
        }
        pending -= 1;
        if (pending === 0) await reload();
      }),
    );
  }

  function boardsLine(p: BrokerPolicy): string {
    const names = (p.boards ?? []).map(
      (id) => data?.boards.find((b) => b.id === id)?.name ?? 'a retired board',
    );
    return names.length === 0
      ? 'Boards: none. Agents on this machine only'
      : `Boards: ${names.join(', ')}`;
  }

  function verbRow(verb: string): HTMLElement {
    const text = VERB_TEXT[verb] ?? { label: verb, detail: '' };
    const p = policyOf(verb);
    const tampered = data?.tampered.includes(verb) ?? false;
    const row = el('div', 'broker-verb');
    row.dataset.verb = verb;
    const id = `broker-switch-${verb.replace('.', '-')}`;
    const head = el('label', 'board-settings-row board-settings-row--push broker-verb-head');
    head.setAttribute('for', id);
    const words = el('span', 'board-settings-label');
    words.appendChild(el('strong', '', text.label));
    words.appendChild(el('small', 'board-settings-note', text.detail));
    head.appendChild(words);
    const sw = el('input', 'board-check') as HTMLInputElement;
    sw.type = 'checkbox';
    sw.id = id;
    sw.setAttribute('role', 'switch');
    sw.checked = p.enabled;
    sw.disabled = tampered;
    sw.addEventListener('change', () => write(verb, (now) => ({ ...now, enabled: sw.checked })));
    head.appendChild(sw);
    row.appendChild(head);
    const boards = el('details', 'broker-boards') as HTMLDetailsElement;
    boards.appendChild(el('summary', '', boardsLine(p)));
    const list = el('div', 'broker-board-list');
    // A board the policy names that is gone from the list (retired) still
    // gets a box, so it can be taken off.
    const live = data?.boards ?? [];
    const gone = (p.boards ?? [])
      .filter((bid) => !live.some((b) => b.id === bid))
      .map((bid) => ({ id: bid, name: 'A retired board' }));
    for (const b of [...live, ...gone]) {
      const line = el('label', 'broker-board');
      const box = el('input', 'board-check') as HTMLInputElement;
      box.type = 'checkbox';
      box.id = `broker-board-${verb.replace('.', '-')}-${b.id}`;
      box.value = b.id;
      box.checked = (p.boards ?? []).includes(b.id);
      box.disabled = tampered;
      box.addEventListener('change', () =>
        write(verb, (now) => {
          const set = new Set(now.boards ?? []);
          if (box.checked) set.add(b.id);
          else set.delete(b.id);
          // No board left: back to agents on this machine, not to nobody.
          const { boards: _old, ...rest } = now;
          return set.size === 0 ? rest : { ...now, boards: [...set] };
        }),
      );
      line.appendChild(box);
      line.appendChild(el('span', '', b.name));
      list.appendChild(line);
    }
    boards.appendChild(list);
    row.appendChild(boards);
    return row;
  }

  function paint(): void {
    const state = doc.getElementById('broker-google-state');
    const button = doc.getElementById('broker-signin') as HTMLButtonElement | null;
    const list = doc.getElementById('broker-verb-list');
    if (!state || !button || !list) return;
    if (!data) {
      state.textContent = 'Only the owner, signed in, can see this page.';
      button.disabled = true;
      list.textContent = '';
      return;
    }
    state.textContent = !data.clientSet
      ? 'The Google client is not set up yet. Fill its two secret cards, then sign in here.'
      : data.connected
        ? 'Signed in. Agents act through the broker and never see the grant.'
        : 'Not signed in. Agents can do nothing with Google until you sign in.';
    button.disabled = !data.clientSet;
    button.textContent = data.connected ? 'Sign in again' : 'Sign in with Google';
    // Keep each open board list open across the redraw a live change causes.
    const open = new Set(
      [...list.querySelectorAll<HTMLElement>('.broker-verb')]
        .filter((r) => r.querySelector('details')?.open)
        .map((r) => r.dataset.verb),
    );
    // And keep keyboard focus on the control that had it: every control has
    // an id that survives the redraw.
    const focused =
      doc.activeElement && list.contains(doc.activeElement) ? doc.activeElement.id : '';
    list.textContent = '';
    for (const verb of data.verbs) {
      const row = verbRow(verb);
      if (open.has(verb)) (row.querySelector('details') as HTMLDetailsElement).open = true;
      list.appendChild(row);
    }
    if (focused) (doc.getElementById(focused) as HTMLElement | null)?.focus();
  }

  async function reload(): Promise<void> {
    data = await deps.api.read();
    paint();
  }

  return {
    async render() {
      chrome();
      await reload();
      const result = new URLSearchParams(deps.location.search).get('google');
      if (result) {
        toast(RESULT_TEXT[result] ?? 'Google sign-in did not finish. Nothing changed.');
        deps.history.replaceState(null, '', '/broker');
      }
    },
    // A change made elsewhere waits for this page's own writes to land.
    changed: async () => {
      if (pending === 0) await reload();
    },
    async settled() {
      while (writes.size > 0) await Promise.all([...writes]);
    },
  };
}
