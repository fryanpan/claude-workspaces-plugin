/**
 * The board's key-terms file: how it is found, what is read out of it, and
 * how many people it says may be in the room.
 */
import { describe, expect, it } from 'bun:test';
import { boardKeyTerms, parseKeyTerms } from '../src/board-key-terms.ts';

describe('reading a key-terms file', () => {
  it('puts people first, wherever the section sits, then places and projects', () => {
    const read = parseKeyTerms(
      [
        '# Key terms',
        '',
        'One name per line. The note-taker listens for these.',
        '',
        '## Places',
        '- Harborlight',
        '## People',
        '- **Alice** — runs the survey',
        '- [Bob](https://example.com/bob) (site lead)',
        '## Projects',
        '* Riverbend: the spring plan',
        '1. Saltmarsh',
      ].join('\n'),
    );
    expect(read.terms).toEqual(['Alice', 'Bob', 'Harborlight', 'Riverbend', 'Saltmarsh']);
    expect(read.people).toEqual(['Alice', 'Bob']);
  });

  it('takes a comma list, drops repeats, and ignores front matter, comments and code', () => {
    const read = parseKeyTerms(
      [
        '---',
        'owner: Alice',
        '---',
        '<!-- - Nobody -->',
        'Harborlight, Riverbend, harborlight',
        '```',
        '- code',
        '```',
        '- Saltmarsh\\_North',
      ].join('\n'),
    );
    expect(read.terms).toEqual(['Harborlight', 'Riverbend', 'Saltmarsh_North']);
    expect(read.people).toEqual([]);
  });

  it('keeps within what the engine takes: 100 terms, 50 characters each', () => {
    const many = Array.from({ length: 130 }, (_, i) => `- Riverbend ${i}`);
    const read = parseKeyTerms(
      [`- ${'Harborlight '.repeat(6)}`, ...many, '## People', '- Alice'].join('\n'),
    );
    expect(read.terms).toHaveLength(100);
    expect(read.terms[0]).toBe('Alice');
    expect(read.terms.every((t) => t.length <= 50)).toBe(true);
  });
});

describe('finding the file on a board', () => {
  const docs: Record<string, { title: string; body: string }> = {
    'd-1': { title: 'Key term ideas', body: '- Bob' },
    'd-2': { title: 'key-terms.md', body: '- Alice' },
  };
  const sources = {
    boardOf: (docId: string) => (docId === 'huddle' ? 'ws-1' : undefined),
    docIds: () => Object.keys(docs),
    docMeta: (id: string): { title?: string; sourceUrl?: string } | undefined => docs[id],
    readBody: (id: string) => docs[id]?.body ?? null,
  };

  it('reads the doc called "Key terms" on the board the meeting is on', () => {
    expect(boardKeyTerms(sources, 'huddle').terms).toEqual(['Alice']);
  });

  it('knows a doc with no title by the name of its file', () => {
    const docMeta = (id: string) => (id === 'd-1' ? { sourceUrl: '/notes/key-terms.md' } : {});
    expect(boardKeyTerms({ ...sources, docMeta }, 'huddle').terms).toEqual(['Bob']);
  });

  it('is empty with no board, no such doc, or a doc that cannot be read', () => {
    expect(boardKeyTerms(sources, 'elsewhere').terms).toEqual([]);
    expect(boardKeyTerms({ ...sources, docIds: () => ['d-1'] }, 'huddle').terms).toEqual([]);
    const broken = {
      ...sources,
      readBody: () => {
        throw new Error('gone');
      },
    };
    expect(boardKeyTerms(broken, 'huddle').terms).toEqual([]);
  });
});
