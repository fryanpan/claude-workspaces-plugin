/**
 * A Cmd/Ctrl, Shift or middle click on the Library opens a new tab, as on any
 * link (Bryan, by voice). A file the board holds was already a plain link; a
 * project file with no doc yet was `href="#"`, so the browser opened the
 * Library again in the new tab. It now links to the Library address that
 * opens it on load, and a plain click still binds it in place. The places
 * and "See all files" carry the address `new-tab-click.ts` opens.
 *
 * All fixtures synthetic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { LibraryPayload } from '../src/board/library-model.ts';
import { libraryRowHref } from '../src/board/library-model.ts';
import { settle } from './boot-harness.ts';
import { driveLibrary } from './support/library-drive.ts';

const WS = 'w-board';
const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;

const PAYLOAD: LibraryPayload = {
  project: { name: 'riverbend', path: '~/dev/riverbend' },
  meetings: [],
  files: [
    { name: 'Tide gauge notes', at: NOW, created: NOW, open: 'docs/tide gauge.md' },
    ...Array.from({ length: 11 }, (_, i) => ({
      name: `Saltmarsh plan ${i + 1}`,
      at: NOW - (i + 1) * HOUR,
      created: NOW - (i + 1) * HOUR,
      href: `/workspaces/${WS}/docs/saltmarsh-${i + 1}`,
      docId: `saltmarsh-${i + 1}`,
    })),
  ],
  where: [
    {
      kind: 'documents',
      unset: false,
      places: [{ key: 'documents:docs:', label: 'docs', folder: true, stray: false }],
    },
  ],
};

const OPEN_HREF = `/workspaces/${WS}/library?open=docs%2Ftide%20gauge.md`;

const drive = () => driveLibrary(WS, PAYLOAD, NOW, { recentTab: 'modified' });

/** A click the way the browser sends one, so `defaultPrevented` says whether
 *  the page took it over. */
const press = (el: Element, init: MouseEventInit): MouseEvent => {
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(ev);
  return ev;
};

describe('libraryRowHref', () => {
  it('is a held doc’s page, or the Library address that opens a project file', () => {
    expect(libraryRowHref({ name: 'a', href: `/workspaces/${WS}/docs/a` }, WS)).toBe(
      `/workspaces/${WS}/docs/a`,
    );
    expect(libraryRowHref({ name: 'b', open: 'docs/tide gauge.md' }, WS)).toBe(OPEN_HREF);
  });
});

describe('the Library under a modifier click', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('links a project file with no doc to the address that opens it, never to "#"', async () => {
    const { page, root } = drive();
    await page.open();
    const rows = [...root.querySelectorAll('a[data-open]')];
    expect(rows.length).toBeGreaterThan(0);
    for (const a of rows) expect(a.getAttribute('href')).toBe(OPEN_HREF);
  });

  it('leaves a Cmd, Ctrl or Shift click on that row to the browser, and binds nothing', async () => {
    const { page, root, sent, navigated } = drive();
    await page.open();
    const row = root.querySelector('a[data-open]') as HTMLAnchorElement;
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) {
      expect(press(row, init).defaultPrevented, JSON.stringify(init)).toBe(false);
    }
    expect(sent).toEqual([]);
    expect(navigated).toEqual([]);
  });

  it('still binds the file and goes to its page on a plain click', async () => {
    const { page, root, sent, navigated } = drive();
    await page.open();
    const row = root.querySelector('a[data-open]') as HTMLAnchorElement;
    expect(press(row, {}).defaultPrevented).toBe(true);
    await settle();
    expect(sent).toEqual([
      {
        path: `/workspaces/${WS}/library/open`,
        method: 'POST',
        body: { path: 'docs/tide gauge.md' },
      },
    ]);
    expect(navigated).toEqual([`/workspaces/${WS}/docs/library-x`]);
  });

  it('gives "See all files" and each place the address a new tab opens', async () => {
    const { page, root } = drive();
    await page.open();
    expect(root.querySelector('.library-more')?.getAttribute('data-href')).toBe(
      `/workspaces/${WS}/library?list=files`,
    );
    expect(root.querySelector('.library-place')?.getAttribute('data-href')).toBe(
      `/workspaces/${WS}/library?place=documents%3Adocs%3A`,
    );
  });

  it('keeps the Recently Created clock in the full list a new tab opens, and that tab honours it', async () => {
    const created = driveLibrary(WS, PAYLOAD, NOW, { recentTab: 'created' });
    await created.page.open();
    const more = created.root.querySelector<HTMLElement>('.library-more');
    expect(more?.dataset.href).toBe(`/workspaces/${WS}/library?list=files&sort=created`);
    // A plain click lands on the same address.
    if (more) press(more, {});
    expect(created.history.url()).toBe(more?.dataset.href);

    const tab = driveLibrary(WS, PAYLOAD, NOW, {
      requestedPlace: { list: 'files', place: null, sort: 'created' },
    });
    await tab.page.open();
    expect(tab.root.querySelector<HTMLSelectElement>('.library-sort[data-list=files]')?.value).toBe(
      'created',
    );
  });
});
