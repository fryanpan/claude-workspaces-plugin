/**
 * Which files get a worker of their own, read from the text each one has.
 *
 * audit: no-text — the texts are given inline; nothing here reads a source file.
 */
import { describe, expect, it } from 'vitest';
import { aloneProject, baseProject, isAloneProject, whyAlone } from './vitest-isolation.ts';

const PLAIN = "import { it } from 'vitest';\nit('x', () => {});";
// Both built, not written out: each is read from any test file that spells it.
const BROWSER = ['const CHROME = chromeForSuite', '();'].join('');
const path = 'packages/x/test/a.test.ts';
const ENVIRONMENT = ['@vitest', 'environment'].join('-');

describe('whyAlone', () => {
  it('lets a plain file share a worker — the control', () => {
    expect(whyAlone(path, PLAIN, true)).toBeNull();
  });

  it('keeps a browser file alone while browsers run, and shares it while its cases skip', () => {
    expect(whyAlone(path, BROWSER, true)).toContain('browser');
    expect(whyAlone(path, BROWSER, false)).toBeNull();
  });

  it('keeps a file alone that launches Chrome whether or not the gate is open', () => {
    expect(whyAlone('scripts/chrome-orphans.test.ts', PLAIN, false)).toContain('browser');
  });

  it('keeps a file alone that mocks a module, however it spells the call', () => {
    expect(whyAlone(path, "vi.mock('../src/a.ts', () => ({}));", false)).toContain('mock');
    expect(whyAlone(path, "vi.doMock('../src/a.ts', () => ({}));", false)).toContain('mock');
    expect(whyAlone(path, 'const f = vi.mocked(g);', false)).toBeNull();
  });

  it('keeps a file alone that names its own environment', () => {
    expect(whyAlone(path, `// ${ENVIRONMENT} node\n${PLAIN}`, false)).toContain('page');
    expect(whyAlone(path, `// ${ENVIRONMENT}-options {}\n${PLAIN}`, false)).toContain('page');
  });

  it('gives a listed file its listed reason', () => {
    expect(whyAlone(path, PLAIN, false, { [path]: 'it leaves a server running' })).toBe(
      'it leaves a server running',
    );
  });
});

describe('project names', () => {
  it('round-trip between the sharing project and the alone one', () => {
    expect(isAloneProject(aloneProject('dom'))).toBe(true);
    expect(isAloneProject('dom')).toBe(false);
    expect(baseProject(aloneProject('dom'))).toBe('dom');
    expect(baseProject('dom')).toBe('dom');
  });
});
