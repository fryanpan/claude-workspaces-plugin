/**
 * Finding every installed server's data dir from its launchd agent, so the
 * wall denies it wherever `CW_DATA_DIR` put it.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { dataDirsOfAgent, findServerDataDirs } from './lead-sandbox-data-dirs.ts';

describe('dataDirsOfAgent', () => {
  it('takes CW_DATA_DIR and a --data-dir in either spelling', () => {
    expect(
      dataDirsOfAgent({
        EnvironmentVariables: { CW_DATA_DIR: '/srv/riverbend-data' },
        ProgramArguments: ['bun', 'serve.ts', '--data-dir', '/srv/a', '--data-dir=/srv/b'],
      }),
    ).toEqual(['/srv/riverbend-data', '/srv/a', '/srv/b']);
  });

  it('resolves a relative one from the working directory, or from / when there is none', () => {
    expect(
      dataDirsOfAgent({
        WorkingDirectory: '/srv/harborlight/repo',
        EnvironmentVariables: { CW_DATA_DIR: '../shared-data' },
        ProgramArguments: ['--data-dir', 'data'],
      }),
    ).toEqual(['/srv/harborlight/shared-data', '/srv/harborlight/repo/data']);
    expect(dataDirsOfAgent({ EnvironmentVariables: { CW_DATA_DIR: 'data' } })).toEqual(['/data']);
  });

  it('ignores an empty value and an agent that names none, and refuses one that is /', () => {
    expect(dataDirsOfAgent({ EnvironmentVariables: { CW_DATA_DIR: ' ' } })).toEqual([]);
    expect(dataDirsOfAgent({ ProgramArguments: ['/usr/bin/true'] })).toEqual([]);
    expect(() => dataDirsOfAgent({ ProgramArguments: ['--data-dir=/'] })).toThrow(/names \//);
    expect(() =>
      dataDirsOfAgent({ WorkingDirectory: '/srv', EnvironmentVariables: { CW_DATA_DIR: '..' } }),
    ).toThrow(/names \//);
  });
});

describe('findServerDataDirs', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-sandbox-data-dirs-')));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const agents = (home: string) => {
    const dir = join(home, 'Library', 'LaunchAgents');
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const plist = (env: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.example.harborlight</string>
<key>ProgramArguments</key><array><string>/usr/bin/true</string></array>
<key>EnvironmentVariables</key><dict>${env}</dict>
</dict></plist>
`;

  it('answers nothing for a home with no launch agents', () => {
    expect(findServerDataDirs(join(root, 'empty'))).toEqual([]);
  });

  it('collects the data dir of every agent, whatever its label', () => {
    const home = join(root, 'two');
    const dir = agents(home);
    writeFileSync(join(dir, 'a.plist'), 'a');
    writeFileSync(join(dir, 'b.plist'), 'b');
    writeFileSync(join(dir, 'notes.txt'), 'not an agent');
    const read = (p: string) =>
      p.endsWith('a.plist')
        ? { EnvironmentVariables: { CW_DATA_DIR: '/srv/harborlight' } }
        : { ProgramArguments: ['--data-dir', '/srv/saltmarsh'] };
    expect(findServerDataDirs(home, read)).toEqual(['/srv/harborlight', '/srv/saltmarsh']);
  });

  it('stops the launch when an agent that names a data dir cannot be read', () => {
    const home = join(root, 'broken');
    writeFileSync(join(agents(home), 'prod.plist'), '<key>CW_DATA_DIR</key> not a plist');
    expect(() => findServerDataDirs(home, () => null)).toThrow(/names a data dir/);
  });

  it('skips an unreadable agent that names no data dir', () => {
    const home = join(root, 'other');
    writeFileSync(join(agents(home), 'other.plist'), 'unrelated');
    expect(findServerDataDirs(home, () => null)).toEqual([]);
  });

  it.skipIf(process.platform !== 'darwin')('reads a real XML agent through plutil', () => {
    const home = join(root, 'real');
    writeFileSync(
      join(agents(home), 'com.example.harborlight.plist'),
      plist('<key>CW_DATA_DIR</key><string>/srv/harborlight-data</string>'),
    );
    expect(findServerDataDirs(home)).toEqual(['/srv/harborlight-data']);
  });
});
