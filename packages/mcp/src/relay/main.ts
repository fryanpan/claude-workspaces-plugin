#!/usr/bin/env node
/**
 * The node relay's process: stdin lines in, stdout lines out, and nothing
 * else loaded. See relay-core.ts for what it does, and
 * packages/plugin/bin/claude-workspaces-mcp.sh for when it runs instead of
 * the compiled relay.
 */
import { appendFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readKeychainSecret, serverFetch } from '../access-headers.ts';
import { readDiscoveryText, resolveBaseUrl } from '../http-client.ts';
import { boardTokenSource, startBoardTokenRenewal } from './board-token-source.ts';
import { readMockFile } from './mock-inline.ts';
import { createRelay } from './relay-core.ts';
import { unixSocketFetch } from './unix-fetch.ts';

// A walled lead's relay reaches its board only over that board's socket.
const boardSocket = process.env.CW_BOARD_SOCKET?.trim() || undefined;
const say = (line: string) => console.error(`[relay] ${line}`);
const baseUrl = () =>
  resolveBaseUrl({ env: process.env, homedir, existsSync, readFileSync: readDiscoveryText });
// A board socket is on this machine and never behind Access.
const toServer = boardSocket
  ? unixSocketFetch(boardSocket)
  : serverFetch(process.env, (url, init) => fetch(url, init), say, baseUrl);
// A board on a project machine: its board agent token, from the Keychain.
const boardToken = boardSocket
  ? null
  : boardTokenSource(process.env, {
      readSecret: (service) => readKeychainSecret(service),
      stateDir: join(homedir(), '.claude', 'claude-workspaces', 'board-tokens'),
      log: say,
    });
if (boardToken) startBoardTokenRenewal({ source: boardToken, fetch: toServer, baseUrl, log: say });

const relay = createRelay({
  env: process.env,
  cwd: process.cwd(),
  homedir,
  existsSync,
  readFileSync: readDiscoveryText,
  fetch: toServer,
  ...(boardSocket ? { boardSocket } : {}),
  ...(boardToken ? { boardToken } : {}),
  // Both name a session the server treats as a board's, never as this user.
  ...(boardSocket || boardToken ? { readMock: readMockFile } : {}),
  write: (line) => {
    process.stdout.write(`${line}\n`);
  },
  log: (...args) => console.error(...args),
  appendFile: (path, text) => appendFileSync(path, text, { mode: 0o600 }),
  ...(process.env.CW_RELAY_INIT_WAIT_MS !== undefined
    ? { initWaitMs: Number(process.env.CW_RELAY_INIT_WAIT_MS) || 0 }
    : {}),
});

console.error(`[relay] node relay started${boardSocket ? ' on a board socket' : ''}`);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf('\n');
  while (nl >= 0) {
    relay.receive(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    nl = buf.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (buf.trim() !== '') relay.receive(buf);
  void relay.close().finally(() => process.exit(0));
});
