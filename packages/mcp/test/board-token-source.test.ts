/**
 * Where the relay's board agent token comes from, and where it may go
 * (board-token-source.ts). The Keychain is never read: the reader is
 * injected. The end-to-end path, through a real server behind a stand-in
 * Access, is packages/server/test/remote-board-token-session.test.ts.
 */
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boardTokenSource } from '../src/relay/board-token-source.ts';

const SERVICE = 'cw-harborlight-board-token';
const MINTED = `at2.${'a'.repeat(24)}.agent-harborlight-lead.harborlight.1900000000000.mintedmac`;
const RENEWED = `at2.${'a'.repeat(24)}.agent-harborlight-lead.harborlight.1900000600000.renewedmac`;
const BASE = 'https://harborlight.example.com';

function source(stored: string | (() => string), log: string[] = []) {
  const stateDir = join(mkdtempSync(join(tmpdir(), 'board-token-src-')), 'state');
  let reads = 0;
  const s = boardTokenSource(
    { CW_BOARD_TOKEN_SERVICE: SERVICE },
    {
      readSecret: (service) => {
        reads += 1;
        if (service !== SERVICE) throw new Error('unexpected service');
        return typeof stored === 'string' ? stored : stored();
      },
      stateDir,
      log: (line) => log.push(line),
    },
  );
  if (!s) throw new Error('no source');
  return { s, stateDir, reads: () => reads, log };
}

describe('board token source', () => {
  it('names no source when the variable is unset', () => {
    const s = boardTokenSource({}, { readSecret: () => MINTED, stateDir: tmpdir(), log: () => {} });
    expect(s).toBeNull();
  });

  it('sends the Keychain value to https or loopback, and to no plain remote host', () => {
    const { s, log } = source(`${MINTED}\n`);
    expect(s.current('http://harborlight.example.com')).toBeNull();
    expect(log.join('\n')).toContain('plain http');
    expect(s.current('http://127.0.0.1:8796')).toBe(MINTED);
    expect(s.current(BASE)).toBe(MINTED);
  });

  it('refuses a value that is not a board agent token, and never says it', () => {
    const { s, log } = source('harborlight-not-a-token');
    expect(s.current(BASE)).toBeNull();
    expect(log.join('\n')).toContain(`${SERVICE} does not hold a board agent token`);
    expect(log.join('\n')).not.toContain('harborlight-not-a-token');
  });

  it('keeps a renewed value at mode 600, used while the Keychain still holds its origin', () => {
    let stored = MINTED;
    const first = source(() => stored);
    expect(first.s.current(BASE)).toBe(MINTED);
    first.s.renewed(RENEWED);
    expect(first.s.current(BASE)).toBe(RENEWED);
    const path = join(first.stateDir, `${SERVICE}.json`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(first.stateDir).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, 'utf8')).not.toContain(MINTED);

    // A refusal makes the next read go back to the store: the renewed value
    // still wins while the Keychain holds what it was renewed from.
    first.s.reset();
    expect(first.s.current(BASE)).toBe(RENEWED);
    // A person stores a new token: that one wins over the old renewal.
    const NEW = MINTED.replace('mintedmac', 'freshmac');
    stored = NEW;
    first.s.reset();
    expect(first.s.current(BASE)).toBe(NEW);
  });

  it('waits before reading a failed Keychain again, and says the failure once', () => {
    const { s, reads, log } = source(() => {
      throw new Error(`the secret was ${MINTED}`);
    });
    expect(s.current(BASE)).toBeNull();
    expect(s.current(BASE)).toBeNull();
    expect(reads()).toBe(1);
    expect(log).toEqual([`board token off: the Keychain service ${SERVICE} could not be read`]);
  });
});
