/**
 * `bun run home-answer:keygen`: the private half goes to a new file only its
 * owner can read, and only the public half is ever printed.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAnswerPublicKey } from '../src/auth/home-answer-signature.ts';
import { readAnswerKey } from '../src/home-remotes-config.ts';

const dir = mkdtempSync(join(tmpdir(), 'home-answer-keygen-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args: string[]) =>
  spawnSync('bun', [join(import.meta.dirname, '../../../infra/home-answer/keygen.ts'), ...args], {
    encoding: 'utf8',
  });

describe('home-answer:keygen', () => {
  it('writes a private key mode 600 and prints the public half that matches it', () => {
    const path = join(dir, 'riverbend.pem');
    const out = run('--private-key-file', path);
    expect(out.status, out.stderr).toBe(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const printed = /^CW_HOME_ANSWER_PUBLIC_KEY=(\S+)$/m.exec(out.stdout)?.[1] ?? '';
    const pub = parseAnswerPublicKey(printed);
    const key = readAnswerKey(path);
    if (!pub || 'error' in key) throw new Error('the pair was not usable');
    const data = Buffer.from('Harborlight');
    expect(verify(null, data, pub, sign(null, data, key))).toBe(true);
    // Nothing of the private half was printed.
    for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
      expect(out.stdout + out.stderr).not.toContain(line);
    }
  });

  it('never overwrites a file', () => {
    const path = join(dir, 'kept.pem');
    expect(run('--private-key-file', path).status).toBe(0);
    const was = readFileSync(path, 'utf8');
    expect(run('--private-key-file', path).status).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(was);
  });

  it('refuses a path inside a git repository, and no path at all', () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const path = join(repo, 'nested.pem');
    expect(run('--private-key-file', path).status).toBe(2);
    expect(existsSync(path)).toBe(false);
    expect(run().status).toBe(2);
  });
});
