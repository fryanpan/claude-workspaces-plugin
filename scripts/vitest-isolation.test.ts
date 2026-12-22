/**
 * Which files get a worker of their own, read from the text each one has.
 *
 * audit: no-text — the texts are given inline; nothing here reads a source file.
 */
import { describe, expect, it } from 'vitest';
import {
  aloneProject,
  baseProject,
  isAloneProject,
  placeOf,
  whyAlone,
} from './vitest-isolation.ts';

const PLAIN = "import { it } from 'vitest';\nit('x', () => {});";
// Both built, not written out: each is read from any test file that spells it.
const BROWSER = ['const CHROME = chromeForSuite', '();'].join('');
const path = 'packages/x/test/a.test.ts';
const ENVIRONMENT = ['@vitest', 'environment'].join('-');

describe('whyAlone', () => {
  it('lets a plain file share a worker — the control', () => {
    expect(whyAlone(path, PLAIN)).toBeNull();
  });

  it('keeps a file alone that launches Chrome past the gate', () => {
    expect(whyAlone('scripts/chrome-orphans.test.ts', PLAIN)).toContain('browser');
  });

  it('keeps a file alone that mocks a module, however it spells the call', () => {
    expect(whyAlone(path, "vi.mock('../src/a.ts', () => ({}));")).toContain('mock');
    expect(whyAlone(path, "vi.doMock('../src/a.ts', () => ({}));")).toContain('mock');
    expect(whyAlone(path, 'const f = vi.mocked(g);')).toBeNull();
  });

  it('keeps a file alone that names its own environment', () => {
    expect(whyAlone(path, `// ${ENVIRONMENT} node\n${PLAIN}`)).toContain('page');
    expect(whyAlone(path, `// ${ENVIRONMENT}-options {}\n${PLAIN}`)).toContain('page');
  });

  it('gives a listed file its listed reason', () => {
    expect(whyAlone(path, PLAIN, { [path]: 'it leaves a server running' })).toBe(
      'it leaves a server running',
    );
  });
});

describe('placeOf', () => {
  it('puts browser files together, and leaves a plain one with its package', () => {
    expect(placeOf(path, BROWSER, true)).toBe('browser');
    expect(placeOf(path, PLAIN, true)).toBe('shared');
  });

  it('leaves a browser file alone that mocks a module or is listed', () => {
    expect(placeOf(path, `${BROWSER}\nvi.mock('../src/a.ts');`, true)).toBe('alone');
    expect(placeOf('packages/widget/test/widget-comment-click.test.ts', BROWSER, true)).toBe(
      'alone',
    );
  });

  it('leaves a browser file with its package while its cases skip', () => {
    expect(placeOf(path, BROWSER, false)).toBe('shared');
  });

  it('takes a browser file that asks for node, which it gets, and no other page', () => {
    expect(placeOf(path, `// ${ENVIRONMENT} node\n${BROWSER}`, true)).toBe('browser');
    expect(placeOf(path, `// ${ENVIRONMENT} happy-dom\n${BROWSER}`, true)).toBe('alone');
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
