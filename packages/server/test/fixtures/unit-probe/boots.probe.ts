/** Starts a real server, for `unit-preload.test.ts`. */
import { expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../../src/server.ts';

it('boots', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'unit-probe-'));
  try {
    const handle = createServer({ port: 0, dataDir });
    expect(handle.port).toBeGreaterThan(0);
    await handle.stop();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
