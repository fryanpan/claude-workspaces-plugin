/**
 * The `--check` rows that run a lead's tools at their job
 * (`lead-sandbox-tool-rows.ts`). Stand-ins for adb and gh, so nothing
 * touches adb's server on 5037 or GitHub; under the real sandbox-exec where
 * it exists.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type Server, createServer } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ghProxySocket } from './gh-proxy-lead.ts';
import { type Machine, SANDBOX_EXEC, buildProfile, parseConfig } from './lead-sandbox-lib.ts';
import {
  adbDevicesRow,
  adbSerials,
  checksAnswer,
  ghPrChecksRow,
  toolJobRows,
} from './lead-sandbox-tool-rows.ts';
import { ADB_SDK, toolNetworkRules } from './lead-sandbox-tools.ts';

describe('reading the answers', () => {
  it("reads adb's serials, and no answer when the header is missing", () => {
    const out = 'List of devices attached\nRIVERBEND02\tdevice\nHARBOR01\tunauthorized\n\n';
    expect(adbSerials({ status: 0, stdout: out })).toEqual([
      'HARBOR01\tunauthorized',
      'RIVERBEND02\tdevice',
    ]);
    expect(adbSerials({ status: 0, stdout: 'List of devices attached\n' })).toEqual([]);
    expect(adbSerials({ status: 1, stdout: out })).toBeNull();
    expect(adbSerials({ status: 0, stdout: 'error: no server' })).toBeNull();
  });

  it('compares two pr checks answers without the elapsed times', () => {
    const a = { status: 0, stdout: 'gates\tpass\t1m2s\thttps://x/1\n', stderr: '' };
    const b = { status: 0, stdout: 'gates\tpass\t1m9s\thttps://x/1\n', stderr: '' };
    expect(checksAnswer(a)).toBe(checksAnswer(b));
    expect(checksAnswer({ ...a, status: 8 })).not.toBe(checksAnswer(a));
    expect(checksAnswer({ ...a, stdout: 'gates\tfail\t1m\n' })).not.toBe(checksAnswer(a));
  });

  it('names the gh row as not run without --turn, and has no row for a tool not listed', () => {
    const lead = { tools: ['gh'], githubRepos: ['a/b'] };
    const off = toolJobRows(lead, '/p.sb', '/', { sdk: '/sdk', env: {}, turn: false });
    expect(off.rows).toEqual([]);
    expect(off.notRun).toEqual([expect.stringContaining('gh pr checks: not run')]);
    const none = toolJobRows({ tools: [], githubRepos: ['a/b'] }, '/p.sb', '/', {
      sdk: '/sdk',
      env: {},
      turn: true,
    });
    expect(none).toEqual({ rows: [], notRun: [] });
  });
});

const HAVE_SANDBOX = process.platform === 'darwin' && existsSync(SANDBOX_EXEC);

describe.skipIf(!HAVE_SANDBOX)('the rows under the real sandbox-exec', () => {
  let root = '';
  let project = '';
  let sdk = '';
  let calls = '';
  let server: Server | null = null;
  let port = 0;
  const profiles: Record<'without' | 'with', string> = { without: '', with: '' };

  beforeAll(async () => {
    root = realpathSync(mkdtempSync('/private/tmp/ltr-'));
    const home = join(root, 'home');
    project = join(home, 'dev', 'harborlight');
    sdk = join(home, ADB_SDK);
    calls = join(root, 'adb-calls');
    mkdirSync(project, { recursive: true });
    mkdirSync(sdk, { recursive: true });
    // A stand-in adb: records each call, then lists one phone.
    writeFileSync(
      join(sdk, 'adb'),
      `#!/bin/sh\necho "$@" >> '${calls}'\nprintf 'List of devices attached\\nRIVERBEND01\\tdevice\\n\\n'\n`,
      { mode: 0o755 },
    );
    // A stand-in gh: one pull request (none in a/empty), one check, and the
    // proxy's refusal when STUB_REFUSE is set. The elapsed time differs on every call.
    writeFileSync(
      join(project, 'gh'),
      [
        '#!/bin/sh',
        'case "$1 $2" in',
        '  "pr list") [ "$4" = a/empty ] || printf "5\\tRiverbend\\tfeature\\tOPEN\\tnow\\n" ;;',
        '  "pr checks")',
        '    if [ -n "$STUB_REFUSE" ]; then echo "HTTP 403: gh proxy: field x is not on the list" >&2; exit 1; fi',
        '    printf "gates\\tpass\\t%ss\\thttps://example.invalid/1\\n" "$$" ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    server = await new Promise<Server>((done, fail) => {
      const s = createServer((c) => c.destroy());
      s.once('error', fail);
      s.listen(0, '127.0.0.1', () => done(s));
    });
    port = (server.address() as { port: number }).port;
    const m: Machine = { home, uid: 99999, realpath: (p) => p };
    for (const key of ['without', 'with'] as const) {
      const parsed = parseConfig(
        {
          leads: [
            {
              name: 'harborlight-lead',
              projects: [project],
              ...(key === 'with' ? { tools: ['adb'] } : {}),
            },
          ],
        },
        home,
      );
      if (!parsed.ok) throw new Error(parsed.error);
      const lead = parsed.config.leads[0];
      if (!lead) throw new Error('fixture has no lead');
      const file = join(root, `${key}.sb`);
      writeFileSync(
        file,
        `${buildProfile(lead, parsed.config, m)}${toolNetworkRules(lead, ghProxySocket(m.uid), port).join('\n')}\n`,
      );
      profiles[key] = file;
    }
  });

  afterAll(() => {
    server?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const node = process.execPath;

  it('passes adb devices for a lead with adb, and fails it for one without, whose adb is refused', () => {
    const own = adbDevicesRow(profiles.with, project, sdk, node, port);
    expect([own.ok, own.says]).toEqual([true, expect.stringContaining('1 device(s) inside')]);
    // The SDK sits under the home deny: the lead without adb cannot run it,
    // though the same file runs outside.
    const other = adbDevicesRow(profiles.without, project, sdk, node, port);
    expect([other.ok, other.says]).toEqual([false, expect.stringContaining('no answer inside')]);
  }, 30_000);

  it("refuses to run adb at all while adb's server is down, so no server starts inside", async () => {
    const closed = await new Promise<number>((done) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => done(p));
      });
    });
    rmSync(calls, { force: true });
    const r = adbDevicesRow(profiles.with, project, sdk, node, closed);
    expect([r.ok, r.says]).toEqual([false, expect.stringContaining('not running outside')]);
    expect(existsSync(calls) ? readFileSync(calls, 'utf8') : '').toBe('');
  }, 30_000);

  it("passes gh pr checks when the walled answer matches the owner's, and fails a proxy refusal", () => {
    const gh = join(project, 'gh');
    const same = ghPrChecksRow(profiles.with, project, 'a/b', {}, gh);
    expect([same.ok, same.says]).toEqual([
      true,
      expect.stringContaining('answers inside as outside'),
    ]);
    const refused = ghPrChecksRow(profiles.with, project, 'a/b', { STUB_REFUSE: '1' }, gh);
    expect([refused.ok, refused.says]).toEqual([
      false,
      expect.stringContaining('refused by the gh proxy'),
    ]);
  }, 30_000);

  it('fails gh pr checks rather than pass on nothing when the repo has no pull request', () => {
    const r = ghPrChecksRow(profiles.with, project, 'a/empty', {}, join(project, 'gh'));
    expect([r.ok, r.says]).toEqual([false, expect.stringContaining('no pull request')]);
  }, 30_000);
});
