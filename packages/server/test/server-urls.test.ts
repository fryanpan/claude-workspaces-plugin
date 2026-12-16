import { afterEach, describe, expect, it } from 'bun:test';
import { createServerUrls } from '../src/server-urls.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

function urls(store: WiringStores, home: Record<string, string>, publicBaseUrl?: string) {
  return createServerUrls({
    opts: publicBaseUrl ? { publicBaseUrl } : {},
    boundPort: () => 8796,
    taskStore: () => store.taskStore,
    docStore: () => store.docStore,
    resolveWorkspaceForDoc: (docId) => home[docId] ?? null,
  });
}

describe('createServerUrls', () => {
  it('builds every link on the operator base when one is set', () => {
    s = wiringStores('server-urls');
    const u = urls(s, { 'd-tides': 'w-harbor' }, 'https://riverbend.example');
    expect(u.externalBaseUrl()).toBe('https://riverbend.example');
    const md = u.withReviewUrl({ docId: 'd-tides', type: 'markdown' as const });
    expect(md.reviewUrl).toBe('https://riverbend.example/workspaces/w-harbor/docs/d-tides');
    const mock = u.withReviewUrl({
      docId: 'd-tides',
      type: 'mockup' as const,
      sourceUrl: 'file:///x.html',
    });
    expect(mock.reviewUrl).toBe('https://riverbend.example/workspaces/w-harbor/mockups/d-tides');
  });

  it('mints no link for a doc no board holds, or for a visitor', () => {
    s = wiringStores('server-urls');
    const u = urls(s, {});
    expect(u.withReviewUrl({ docId: 'd-loose', type: 'markdown' as const }).reviewUrl).toBe(
      undefined,
    );
    expect(u.threadUrl('d-loose', true)).toBeUndefined();
    expect(u.externalBaseUrl()).toContain(':8796');
  });

  it('links a task thread to the task on its board', () => {
    s = wiringStores('server-urls');
    const board = s.taskStore.createWorkspace('Saltmarsh');
    const created = s.taskStore.createTask(board.id, { title: 'Dredge the channel' });
    if (!created.ok) throw new Error('create failed');
    const u = urls(s, {}, 'https://riverbend.example');
    const link = u.threadUrl(`task:${created.task.id}`, false);
    expect(link?.startsWith('https://riverbend.example/')).toBe(true);
    expect(link).toContain(created.task.id);
  });
});
