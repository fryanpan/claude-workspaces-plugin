#!/usr/bin/env bun
/**
 * Make the key pair that lets the owner answer one other server's review
 * items from Home (`packages/server/src/auth/home-answer-signature.ts`).
 *
 *   bun run home-answer:keygen --private-key-file <new file>
 *
 * Writes the private half to a new mode-600 file on this machine and prints
 * the public half, which goes on the other server as
 * CW_HOME_ANSWER_PUBLIC_KEY. Make one pair per server. The private half never
 * leaves this machine and is never printed. A path inside a git repository is
 * refused, so it cannot be committed.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { generateAnswerKeys } from '../../packages/server/src/auth/home-answer-signature.ts';

function insideRepo(path: string): boolean {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
    if (dir === dirname(dir)) return false;
  }
}

const args = process.argv.slice(2);
const i = args.indexOf('--private-key-file');
const given = i >= 0 ? args[i + 1] : undefined;
if (!given) {
  console.error('[home-answer] --private-key-file <new file> is required');
  process.exit(2);
}
const path = resolve(given);
if (insideRepo(path)) {
  console.error(`[home-answer] ${path} is inside a git repository; choose a path outside one`);
  process.exit(2);
}
const keys = generateAnswerKeys();
try {
  // `wx`: never overwrite a key that is already in use.
  writeFileSync(path, keys.privateKey, { flag: 'wx', mode: 0o600 });
} catch (err) {
  const { code } = err as { code?: unknown };
  console.error(`[home-answer] could not write ${path}: ${String(code ?? 'error')}`);
  process.exit(1);
}
console.log(`private key written to ${path}`);
console.log(`CW_HOME_ANSWER_PUBLIC_KEY=${keys.publicKey}`);
