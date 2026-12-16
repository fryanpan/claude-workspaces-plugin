import {
  type MicTabs,
  type MicTabsChannel,
  createAudioPump,
  createMicTabs,
  micTabs,
} from '@claude-workspaces/core';
import { afterEach, describe, expect, it } from 'vitest';
import { MIC_ALREADY_ON, MIC_ALSO_ON, mountMicTabNotice } from '../src/mic-tab-notice.ts';

/**
 * Two tabs of one browser, each with its own `micTabs` and its own page,
 * joined by a channel that behaves like `BroadcastChannel`: a message reaches
 * every OTHER member, later, never the sender. Each tab opens its mic through
 * the real `createAudioPump` over a fake audio graph, so what is tested is the
 * one place every caller's microphone goes through.
 */

function bus() {
  const members: MicTabsChannel[] = [];
  const dead = new Set<MicTabsChannel>();
  const owner = new Map<string, MicTabsChannel>();
  return {
    /** The channel a tab opened stops hearing anything, as a crashed tab's would. */
    kill(id: string) {
      const ch = owner.get(id);
      if (ch) dead.add(ch);
    },
    open(id?: string): MicTabsChannel {
      const ch: MicTabsChannel = {
        onmessage: null,
        postMessage(msg) {
          for (const other of members) {
            if (other === ch || dead.has(other) || dead.has(ch)) continue;
            queueMicrotask(() => other.onmessage?.({ data: msg } as MessageEvent));
          }
        },
      };
      members.push(ch);
      if (id) owner.set(id, ch);
      return ch;
    },
  };
}

function fakeContext(): AudioContext {
  const node = () => ({ connect: () => {}, disconnect: () => {} });
  return {
    sampleRate: 48_000,
    state: 'running',
    resume: async () => {},
    close: async () => {},
    destination: {},
    createMediaStreamSource: node,
    audioWorklet: {
      addModule: async () => {
        throw new Error('no worklet in this test');
      },
    },
    createScriptProcessor: () => ({ ...node(), onaudioprocess: null }),
    createGain: () => ({ ...node(), gain: { value: 1 } }),
  } as unknown as AudioContext;
}

interface Tab {
  tabs: MicTabs;
  doc: Document;
  notice: () => HTMLElement;
  startMic: () => Promise<() => void>;
}

const made: Array<{ destroy(): void }> = [];

/** One clock for every tab, a millisecond a read, so "first" never ties. */
let clock = 1_000;
const now = (): number => ++clock;

/** The grace timers every tab scheduled; `elapse` runs them as if it passed. */
const timers: Array<{ fn: () => void; live: boolean }> = [];
const schedule = (fn: () => void): (() => void) => {
  const t = { fn, live: true };
  timers.push(t);
  return () => {
    t.live = false;
  };
};
const elapse = (): void => {
  for (const t of timers.splice(0)) if (t.live) t.fn();
};

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const kept = new Map<string, string>();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
}

function tab(
  channels: ReturnType<typeof bus>,
  id: string,
  title: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = null,
): Tab {
  const doc = document.implementation.createHTMLDocument(title);
  doc.title = title;
  const tabs = createMicTabs({
    id,
    open: () => channels.open(id),
    pageLabel: () => doc.title,
    storage,
    now,
    schedule,
  });
  const notice = mountMicTabNotice({ document: doc, tabs });
  made.push(notice);
  return {
    tabs,
    doc,
    notice: () => notice.element,
    async startMic() {
      const pump = await createAudioPump({} as MediaStream, fakeContext(), { tabs });
      return () => pump.stop();
    },
  };
}

/** Let every queued channel message land. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const shown = (t: Tab): string | null =>
  t.notice().hidden ? null : (t.notice().querySelector('.mic-tabs__text')?.textContent ?? '');

afterEach(() => {
  for (const n of made.splice(0)) n.destroy();
  timers.length = 0;
});

describe('mic on in two tabs', () => {
  it('warns the second tab, naming the first; a start after the first stopped warns nothing', async () => {
    const channels = bus();
    const a = tab(channels, 'a', 'Board · Harborlight');
    const b = tab(channels, 'b', 'Riverbend plan');
    a.tabs.setLabel('the meeting “Saltmarsh weekly”');

    const stopA = await a.startMic();
    await settle();
    expect(shown(a), 'one tab alone says nothing').toBeNull();

    const stopB = await b.startMic();
    await settle();
    expect(shown(b)).toContain(MIC_ALREADY_ON);
    expect(shown(b), 'names the meeting the other tab records').toContain(
      'the meeting “Saltmarsh weekly”',
    );
    expect(b.notice().dataset.kind).toBe('warn');
    expect(shown(a), 'the first tab hears of the second').toContain(MIC_ALSO_ON);
    expect(shown(a)).toContain('Riverbend plan');
    expect(a.notice().dataset.kind).toBe('note');

    stopA();
    elapse();
    await settle();
    expect(shown(b), 'the warning goes when the other tab stops').toBeNull();

    stopB();
    elapse();
    await settle();
    await b.startMic();
    await settle();
    expect(shown(b), 'a fresh start with no other mic on').toBeNull();
    expect(shown(a)).toBeNull();
  });

  it('a page title names a tab with no meeting, and a closed notice stays closed for the same tabs', async () => {
    const channels = bus();
    const a = tab(channels, 'a', 'Harborlight · Tasks');
    const b = tab(channels, 'b', 'Riverbend plan');
    await a.startMic();
    await b.startMic();
    await settle();
    expect(shown(b)).toBe(`${MIC_ALREADY_ON} Harborlight · Tasks`);

    b.notice().querySelector('button')?.click();
    expect(shown(b)).toBeNull();

    a.tabs.setLabel('the meeting “Saltmarsh weekly”');
    await settle();
    expect(shown(b), 'a rename is not a new tab').toBeNull();

    const c = tab(channels, 'c', 'Saltmarsh notes');
    await c.startMic();
    await settle();
    expect(shown(b), 'a closed notice comes back when another tab turns its mic on').toContain(
      MIC_ALREADY_ON,
    );
  });

  it('a label set while the mic is on reaches the other tab', async () => {
    const channels = bus();
    const a = tab(channels, 'a', 'Harborlight · Tasks');
    const b = tab(channels, 'b', 'Riverbend plan');
    await a.startMic();
    await b.startMic();
    await settle();
    a.tabs.setLabel('the meeting “Saltmarsh weekly”');
    await settle();
    expect(shown(b)).toBe(`${MIC_ALREADY_ON} the meeting “Saltmarsh weekly”`);
  });

  it('a mic paused for a spoken answer and back within the grace tells nobody', async () => {
    const channels = bus();
    const a = tab(channels, 'a', 'Harborlight');
    const b = tab(channels, 'b', 'Riverbend');
    const pump = await createAudioPump({} as MediaStream, fakeContext(), { tabs: a.tabs });
    await b.startMic();
    await settle();
    b.notice().querySelector('button')?.click();
    pump.pauseMic?.();
    await settle();
    pump.replaceStream?.({} as MediaStream);
    elapse();
    await settle();
    expect(shown(a), 'still sees the other tab').toContain('Riverbend');
    expect(shown(b), 'the closed warning stays closed').toBeNull();
    expect(b.tabs.state().before.map((h) => h.id)).toEqual(['a']);
  });

  it('coming back to a tab asks again, and a tab that crashed without saying off is dropped', async () => {
    const channels = bus();
    const doc = document.implementation.createHTMLDocument('Riverbend');
    let visible: DocumentVisibilityState = 'hidden';
    const listeners: Array<() => void> = [];
    const page = {
      get visibilityState() {
        return visible;
      },
      addEventListener: (_: string, fn: () => void) => void listeners.push(fn),
    } as unknown as Document;
    const tabsB = createMicTabs({
      id: 'b',
      open: () => channels.open(),
      pageLabel: () => 'Riverbend',
      storage: null,
      now,
      schedule,
      document: page,
    });
    made.push(mountMicTabNotice({ document: doc, tabs: tabsB }));
    // Tab A turns its mic on, then dies: its channel stops answering.
    const a = tab(channels, 'a', 'Harborlight');
    await a.startMic();
    await createAudioPump({} as MediaStream, fakeContext(), { tabs: tabsB });
    await settle();
    expect(tabsB.state().before.map((h) => h.id)).toEqual(['a']);
    channels.kill('a');
    visible = 'visible';
    for (const fn of listeners) fn();
    await settle();
    expect(tabsB.state().before.length, 'kept while it may still answer').toBe(1);
    elapse();
    expect(tabsB.state().before, 'nobody answered').toEqual([]);
  });

  it('one instance per window, so two bundles on one page are not two tabs', () => {
    expect(micTabs()).toBe(micTabs());
    expect((globalThis as { __cwMicTabs?: unknown }).__cwMicTabs).toBe(micTabs());
  });

  it('the Mac’s own audio is not announced as a microphone', async () => {
    const channels = bus();
    const a = tab(channels, 'a', 'Harborlight');
    const b = tab(channels, 'b', 'Riverbend');
    await createAudioPump({} as MediaStream, fakeContext(), { tabs: a.tabs, microphone: false });
    await b.startMic();
    await settle();
    expect(shown(b)).toBeNull();
  });

  it('a page move in the first tab keeps it first: its next page is not warned, the other still is', async () => {
    const channels = bus();
    const session = memoryStorage();
    const a1 = tab(channels, 'a1', 'Harborlight · Tasks', session);
    const b = tab(channels, 'b', 'Riverbend plan');
    const leave = await a1.startMic();
    await b.startMic();
    await settle();
    // The page unloads (its mic with it) and the same tab's next page opens it.
    leave();
    elapse();
    const a2 = tab(channels, 'a2', 'Harborlight · Saltmarsh plan', session);
    await a2.startMic();
    await settle();
    expect(shown(a2), 'still the first tab').toContain(MIC_ALSO_ON);
    expect(shown(b)).toBe(`${MIC_ALREADY_ON} Harborlight · Saltmarsh plan`);
  });

  it('a paused listen (tracks stopped, graph kept) is not a mic on until it feeds again', async () => {
    const channels = bus();
    const a = tab(channels, 'a', 'Harborlight');
    const b = tab(channels, 'b', 'Riverbend');
    const pump = await createAudioPump({} as MediaStream, fakeContext(), { tabs: a.tabs });
    pump.pauseMic?.();
    elapse();
    await b.startMic();
    await settle();
    expect(shown(b), 'paused in the other tab').toBeNull();
    pump.replaceStream?.({} as MediaStream);
    await settle();
    expect(shown(b), 'listening again').toContain(MIC_ALSO_ON);
  });

  it('a capture that reopens (new graph up, old one down) keeps its tab on', async () => {
    const channels = bus();
    const a = tab(channels, 'a', 'Harborlight');
    const b = tab(channels, 'b', 'Riverbend');
    const first = await a.startMic();
    await a.startMic();
    first();
    await b.startMic();
    await settle();
    expect(shown(b)).toContain('Harborlight');
  });
});
