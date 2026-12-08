/**
 * The Library's first read asks once more, after a short wait, when the
 * connection dropped — and only then. A refusal is an answer, and asking it
 * again would only delay "The library could not load."
 *
 * All fixtures synthetic.
 */
import { describe, expect, it } from 'vitest';
import type { LibraryPayload } from '../src/board/library-model.ts';
import { WS } from './support/board-drive.ts';
import { driveLibrary } from './support/library-drive.ts';

const NOW = 1_700_000_000_000;
const PAYLOAD: LibraryPayload = {
  project: { name: 'riverbend', path: '~/riverbend' },
  meetings: [],
  files: [
    { name: 'Tide log', at: NOW, href: `/workspaces/${WS}/docs/tide-log`, docId: 'tide-log' },
  ],
};

describe('the Library first read', () => {
  it('waits, then asks again after a dropped connection', async () => {
    const waits: number[] = [];
    const items: (LibraryPayload | null | 'dropped')[] = ['dropped', PAYLOAD];
    const { page, root } = driveLibrary(WS, PAYLOAD, NOW, { items, waits });
    await page.open();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(root.querySelector('.library-empty')?.textContent ?? '').not.toBe(
      'The library could not load.',
    );
    expect(items).toHaveLength(0);
  });

  it('does not ask again after a refusal', async () => {
    const waits: number[] = [];
    const items: (LibraryPayload | null | 'dropped')[] = [null, PAYLOAD];
    const { page, root } = driveLibrary(WS, PAYLOAD, NOW, { items, waits });
    await page.open();
    expect(waits).toHaveLength(0);
    expect(items).toHaveLength(1);
    expect(root.querySelector('.library-empty')?.textContent).toBe('The library could not load.');
  });

  it('says it could not load when the second ask drops too', async () => {
    const { page, root } = driveLibrary(WS, PAYLOAD, NOW, {
      items: ['dropped', 'dropped'],
      waits: [],
    });
    await page.open();
    expect(root.querySelector('.library-empty')?.textContent).toBe('The library could not load.');
  });
});
