/**
 * A doc opened for the first time on a device shows its words, and takes
 * typing, without waiting for its socket; and loses nothing when its early
 * read never comes. `doc-first-open-browser-driver.ts` does it in headless
 * Chromium; these cases read the JSON it prints.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { DocFirstOpenRun } from './doc-first-open-reading.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'doc-first-open-browser-driver.ts');

let run: Partial<DocFirstOpenRun> = {};
let steps = '';
function found<K extends keyof DocFirstOpenRun>(key: K): DocFirstOpenRun[K] {
  const value = run[key];
  if (value === undefined) throw new Error(`the driver stopped before "${key}":\n${steps}`);
  return value;
}

describe.skipIf(CHROME === null)('a doc opened for the first time on this device', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 190_000 });
    steps = r.stderr
      .split('\n')
      .filter((l) => l.startsWith('[doc-first-open'))
      .join('\n');
    run = JSON.parse(r.stdout.trim().split('\n').pop() || '{}') as Partial<DocFirstOpenRun>;
  }, 200_000);

  it('can be read and typed in while its socket has yet to open', () => {
    const { text, sockets, said } = found('socketHeld');
    expect(text).toContain('High water at noon.');
    // The page did ask for its socket; the gate held it.
    expect(sockets).toBeGreaterThan(0);
    expect(said).toBe('used');
  });

  it('carries those words to the file once the socket opens', () => {
    expect(found('typed')).toContain('Alice checked it at noon. High water at noon.');
    expect(found('typed').match(/High water/g)).toHaveLength(1);
  });

  it('asks for no bytes when it is opened again', () => {
    expect(found('again').bytesAsked).toBe(0);
  });

  it('shows its words from the socket when its bytes never come', () => {
    const { text, bytesAsked, said } = found('bytesHeld');
    expect(text).toContain('It leaves on the hour.');
    expect(bytesAsked).toBe(1);
    expect(said).toBe('late');
  });
});
