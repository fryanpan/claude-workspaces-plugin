/**
 * What `applyBlockEdits` does with a block the caller does not own.
 *
 * The contract is the one a person relies on without ever reading it: an
 * agent can propose anything, and nothing it proposes removes a word until
 * somebody accepts. Every case below is held to the same three checks —
 *
 * 1. straight after the batch, the ACCEPTED state (what the file on disk
 *    gets) is exactly what it was, and every character of the original is
 *    still in the live doc;
 * 2. rejecting the proposal puts the doc back exactly, with no stray blocks;
 * 3. accepting it produces exactly what the direct edit would have produced,
 *    had the caller owned the block.
 *
 * The prod incident was a fenced code block replaced by a replacement that
 * was itself several blocks, so that is the first target here. All fixtures
 * are synthetic. The repo is public.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { mdxFlowSources } from './mdx-components.ts';
import { type BlockEdit, applyBlockEdits, blocksAuthoredBy } from './prose-batch.ts';
import { getProseFragment, walkProse } from './prose-fragment.ts';
import { parseMarkdownBlocks, serializeFragmentToMarkdown } from './prose-markdown.ts';
import { claimSubtree, ensureBlockIds, findBlockById, readOutline } from './prose-outline.ts';
import {
  acceptSuggestion,
  listSuggestions,
  rejectSuggestion,
  suggestReplace,
} from './suggest-ops.ts';

const AGENT = 'agent:note-taker';
const SUGGESTER = { id: AGENT, name: 'Note Taker', color: '#4a90d9' };

function docOf(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  getProseFragment(doc).insert(0, parseMarkdownBlocks(markdown));
  ensureBlockIds(doc);
  return doc;
}

/** A second doc with the same content AND the same block ids. */
function twin(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

const md = (doc: Y.Doc): string => serializeFragmentToMarkdown(getProseFragment(doc)).trimEnd();
/** Every character the live doc holds, proposals included. */
const liveText = (doc: Y.Doc): string =>
  walkProse(getProseFragment(doc))
    .segments.map((s) => s.node.toString())
    .join('\n');
const blockCount = (doc: Y.Doc): number => getProseFragment(doc).length;
const plain = (n: unknown): string =>
  n instanceof Y.XmlElement ? n.toArray().map(plain).join('/') : String(n);
/** The text of every block the caller holds, in document order. */
const authored = (doc: Y.Doc): string[] => blocksAuthoredBy(doc, AGENT).map(plain);

const apply = (doc: Y.Doc, edits: BlockEdit[]) =>
  applyBlockEdits(doc, edits, { author: AGENT, suggestionAuthor: SUGGESTER });

const idOf = (doc: Y.Doc, needle: string): string => {
  const found = readOutline(doc).find((e) => e.text.includes(needle));
  if (!found) throw new Error(`no block reading ${needle}`);
  return found.id;
};

/** About 8,000 characters of fence body, the size of the prod blocks. */
const LONG_CODE = Array.from(
  { length: 200 },
  (_, i) => `step ${String(i).padStart(3, '0')}: sluice.drain(gate=${i})`,
).join('\n');

const MULTI_BLOCK = [
  '### Gate rollout',
  '',
  '- Open the east gate first',
  '  - then the west',
  '- Log every reading',
  '',
  '```ts',
  'const gates = ["east", "west"];',
  '```',
].join('\n');

const FIXTURE = [
  '# Drainage plan',
  '',
  'A paragraph a person wrote.',
  '',
  '```text',
  LONG_CODE,
  '```',
  '',
  '## Notes',
  '',
  '- A bullet a person wrote',
  '  - with a sub-point',
  '- A second bullet',
  '',
  '> A quoted line.',
  '>',
  '> A second quoted paragraph.',
  '',
  'Closing words.',
].join('\n');

const TARGETS: Array<[string, string]> = [
  ['a fenced code block', 'step 000'],
  ['a paragraph', 'A paragraph a person wrote.'],
  ['a heading', 'Notes'],
  ['a bullet with a sub-point', 'A bullet a person wrote'],
  ['a blockquote', 'A quoted line.'],
];

const REPLACEMENTS: Array<[string, string]> = [
  ['multi-block markdown', MULTI_BLOCK],
  ['one line', 'One plain sentence instead.'],
];

/**
 * Check 1: nothing is gone. The accepted state is byte-identical and every
 * original character is still in the live doc; every `suggested` outcome
 * names a proposal that is listed.
 */
function expectNothingLost(before: { md: string; text: string }, doc: Y.Doc, sids: string[]) {
  expect(md(doc)).toBe(before.md);
  for (const line of before.text.split('\n')) expect(liveText(doc)).toContain(line);
  const listed = listSuggestions(doc).map((s) => s.sid);
  for (const sid of sids) expect(listed).toContain(sid);
}

describe('a replace of a block the caller does not own', () => {
  for (const [targetName, needle] of TARGETS) {
    for (const [replName, replacement] of REPLACEMENTS) {
      it(`${targetName}, replaced by ${replName}: a pending proposal, then either answer`, () => {
        const doc = docOf(FIXTURE);
        const before = { md: md(doc), text: liveText(doc), blocks: blockCount(doc) };
        const blockId = idOf(doc, needle);
        // The owned twin: same doc, same ids, target claimed — the direct edit.
        const direct = twin(doc);
        const owned = findBlockById(getProseFragment(direct), blockId);
        expect(owned).toBeTruthy();
        claimSubtree(owned as Y.XmlElement, AGENT);
        // A DIRECT replace hands a bullet's sub-points to the new bullet
        // (`prose-batch-structure.ts`); a proposal strikes the whole block, so
        // accepting it takes them. The twin drops them first so the rest of
        // the two states can still be compared byte for byte.
        for (const child of (owned as Y.XmlElement).toArray()) {
          if (child instanceof Y.XmlElement && child.nodeName === 'bulletList') {
            (owned as Y.XmlElement).delete((owned as Y.XmlElement).toArray().indexOf(child), 1);
          }
        }
        expect(
          apply(direct, [{ op: 'replace_block', blockId, markdown: replacement }]).applied,
        ).toBe(1);

        const res = apply(doc, [{ op: 'replace_block', blockId, markdown: replacement }]);
        expect(res).toMatchObject({ applied: 0, suggested: 1, failed: 0 });
        const sid = res.outcomes[0]?.suggestionId as string;
        expect(sid).toBeTruthy();
        expectNothingLost(before, doc, [sid]);

        const accepted = twin(doc);
        expect(acceptSuggestion(accepted, sid)).toEqual({ ok: true });
        expect(md(accepted)).toBe(md(direct));
        // ...and the caller holds what it wrote, as after the direct edit.
        expect(authored(accepted)).toEqual(authored(direct));
        expect(listSuggestions(accepted)).toEqual([]);

        expect(rejectSuggestion(doc, sid)).toEqual({ ok: true });
        expect(md(doc)).toBe(before.md);
        expect(liveText(doc)).toBe(before.text);
        expect(blockCount(doc)).toBe(before.blocks);
        expect(listSuggestions(doc)).toEqual([]);
      });
    }
  }

  it('offers the replacement as blocks, not as characters inside the code', () => {
    const doc = docOf(FIXTURE);
    apply(doc, [{ op: 'replace_block', blockId: idOf(doc, 'step 000'), markdown: MULTI_BLOCK }]);
    const kinds = getProseFragment(doc)
      .toArray()
      .map((el) => (el instanceof Y.XmlElement ? el.nodeName : 'text'));
    // The original fence, then a heading, a list and a second fence — not one
    // code block whose text has grown a `###`.
    expect(kinds.slice(2, 6)).toEqual(['codeBlock', 'heading', 'bulletList', 'codeBlock']);
    const code = getProseFragment(doc).get(2) as Y.XmlElement;
    expect(
      code
        .toArray()
        .map((t) => t.toString())
        .join(''),
    ).not.toContain('###');
  });

  it('a whitespace replacement is `empty`, not a proposal to strike the block', () => {
    const doc = docOf(FIXTURE);
    const before = md(doc);
    const res = apply(doc, [
      { op: 'replace_block', blockId: idOf(doc, 'A paragraph a person'), markdown: '  \n ' },
    ]);
    expect(res.outcomes[0]).toMatchObject({ status: 'failed', error: 'empty' });
    expect(md(doc)).toBe(before);
    expect(listSuggestions(doc)).toEqual([]);
  });

  for (const [name, needle, markdown] of [
    ['a replacement with no words in it', 'step 000', '---'],
    ['a replacement with words AND a rule', 'step 000', 'Above.\n\n---\n\nBelow.'],
    // The offered bullet has words, so a check of top-level blocks passes it;
    // the rule built INSIDE the item is what would reach the file while the
    // proposal is still pending.
    ['a bullet holding words AND a rule', 'A bullet a person wrote', '- Proposed\n\n  ---'],
  ] as Array<[string, string, string]>) {
    it(`${name} fails whole, and leaves nothing behind`, () => {
      // A rule can carry no mark, so it would have reached disk unasked; and
      // proposing only the words would make accepting write half the edit.
      const doc = docOf(FIXTURE);
      const before = { md: md(doc), text: liveText(doc), blocks: blockCount(doc) };
      const res = apply(doc, [{ op: 'replace_block', blockId: idOf(doc, needle), markdown }]);
      expect(res.outcomes[0]).toMatchObject({ status: 'failed', error: 'suggest-failed' });
      expect(res.outcomes[0]?.reason).toContain('no text');
      expect(md(doc)).toBe(before.md);
      expect(liveText(doc)).toBe(before.text);
      expect(blockCount(doc)).toBe(before.blocks);
      expect(listSuggestions(doc)).toEqual([]);
    });
  }
});

describe('a delete of a block the caller does not own', () => {
  it('strikes the WHOLE block, so accepting removes all of it', () => {
    // It used to strike only the block's FIRST text block: accepting a delete
    // of a bullet removed the bullet's own line and left its sub-point behind,
    // promoted into the list in its place.
    const doc = docOf(FIXTURE);
    const before = { md: md(doc), text: liveText(doc) };
    const blockId = idOf(doc, 'A bullet a person wrote');
    const direct = twin(doc);
    claimSubtree(findBlockById(getProseFragment(direct), blockId) as Y.XmlElement, AGENT);
    expect(apply(direct, [{ op: 'delete_block', blockId }]).applied).toBe(1);

    const res = apply(doc, [{ op: 'delete_block', blockId }]);
    const sid = res.outcomes[0]?.suggestionId as string;
    expect(res.suggested).toBe(1);
    expectNothingLost(before, doc, [sid]);

    const accepted = twin(doc);
    acceptSuggestion(accepted, sid);
    expect(md(accepted)).toBe(md(direct));
    expect(md(accepted)).not.toContain('with a sub-point');

    rejectSuggestion(doc, sid);
    expect(md(doc)).toBe(before.md);
  });
});

describe('a block that already carries somebody else’s proposal', () => {
  // Proposing around the marked words would report a whole-block change while
  // accepting it left them beside the replacement; re-marking them would take
  // them from the first proposal. So the edit is refused, and says why.
  const edits: Array<[string, (id: string) => BlockEdit]> = [
    ['a replace', (blockId) => ({ op: 'replace_block', blockId, markdown: 'Agent words.' })],
    ['a delete', (blockId) => ({ op: 'delete_block', blockId })],
  ];
  for (const [name, edit] of edits) {
    it(`refuses ${name}, and leaves the first proposal whole`, () => {
      const doc = docOf(FIXTURE);
      const first = suggestReplace(doc, {
        find: 'a person wrote.',
        replace: 'somebody typed.',
        author: { id: 'person:doc-owner', name: 'Doc owner', color: '#aa5500' },
      });
      expect(first.ok).toBe(true);
      const before = { md: md(doc), text: liveText(doc), blocks: blockCount(doc) };

      const res = apply(doc, [edit(idOf(doc, 'A paragraph a'))]);
      expect(res.outcomes[0]).toMatchObject({ status: 'failed', error: 'suggest-failed' });
      expect(res.outcomes[0]?.reason).toContain('pending suggestion');
      expect(md(doc)).toBe(before.md);
      expect(liveText(doc)).toBe(before.text);
      expect(blockCount(doc)).toBe(before.blocks);
      const listed = listSuggestions(doc);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.deletedText).toBe('a person wrote.');
      expect(listed[0]?.insertedText).toBe('somebody typed.');
    });
  }
});

describe('a batch of proposals', () => {
  it('loses nothing, whatever mix of targets it names', () => {
    const doc = docOf(FIXTURE);
    const before = { md: md(doc), text: liveText(doc) };
    const res = apply(doc, [
      { op: 'replace_block', blockId: idOf(doc, 'step 000'), markdown: MULTI_BLOCK },
      { op: 'replace_block', blockId: idOf(doc, 'Closing words.'), markdown: MULTI_BLOCK },
      { op: 'delete_block', blockId: idOf(doc, 'A second bullet') },
      { op: 'replace_block', blockId: 'bnot-a-real-id', markdown: 'x' },
    ]);
    expect(res).toMatchObject({ applied: 0, suggested: 3, failed: 1 });
    const sids = res.outcomes.flatMap((o) => (o.suggestionId ? [o.suggestionId] : []));
    expectNothingLost(before, doc, sids);
    // Every outcome is either a listed proposal or a failure that wrote
    // nothing — there is no third state in which words went missing.
    for (const o of res.outcomes) {
      expect(o.status === 'suggested' ? Boolean(o.suggestionId) : o.status === 'failed').toBe(true);
    }
  });

  it('lands as ONE update, direct edits and proposals together', () => {
    // A reader between two updates would see the direct edits without the
    // proposals beside them — half a batch.
    const doc = docOf(FIXTURE);
    const origins: unknown[] = [];
    doc.on('update', (_u: Uint8Array, origin: unknown) => origins.push(origin));
    const res = apply(doc, [
      { op: 'insert_at_end', markdown: 'An agent footnote.' },
      { op: 'replace_block', blockId: idOf(doc, 'step 000'), markdown: MULTI_BLOCK },
    ]);
    expect(res).toMatchObject({ applied: 1, suggested: 1, failed: 0 });
    expect(origins).toEqual(['agent']);
  });
});

/**
 * A REPLACE THE CALLER ASKS TO BE A PROPOSAL, on a block it owns outright.
 *
 * Ownership decides this by default, and for a note-taker's own bullets that
 * is right: it wrote them a moment ago and revising them is the job. A
 * HEADING is not that. Renaming one changes what every line beneath it is
 * filed under, and a reader who looks away for ten minutes should not come
 * back to a page reorganised under a different name. So the note-taker asks
 * for the rename and the reader decides (`notes-heading-rename.ts`).
 */
describe('a replace the caller asked to propose', () => {
  const DOC = '## Pricing\n\nA line under it.\n';

  it('becomes a suggestion even though the caller owns the block', () => {
    const doc = docOf(DOC);
    for (const el of getProseFragment(doc).toArray() as Y.XmlElement[]) claimSubtree(el, AGENT);
    const before = md(doc);
    const res = apply(doc, [
      { op: 'replace_block', blockId: idOf(doc, 'Pricing'), markdown: '## Pricing and packaging' },
    ]);
    // MUTATION CONTROL: without the flag the same edit is written straight in.
    expect(res).toMatchObject({ applied: 1, suggested: 0 });
    expect(md(doc)).toContain('## Pricing and packaging');

    const asked = docOf(DOC);
    for (const el of getProseFragment(asked).toArray() as Y.XmlElement[]) claimSubtree(el, AGENT);
    const out = apply(asked, [
      {
        op: 'replace_block',
        blockId: idOf(asked, 'Pricing'),
        markdown: '## Pricing and packaging',
        propose: true,
      },
    ]);
    expect(out).toMatchObject({ applied: 0, suggested: 1, failed: 0 });
    // The accepted doc — what the file on disk gets — still says Pricing.
    expect(md(asked)).toBe(before.trimEnd());
    expect(listSuggestions(asked)).toHaveLength(1);
    // And accepting it produces what the direct edit produced.
    const sid = out.outcomes[0]?.suggestionId as string;
    acceptSuggestion(asked, sid);
    expect(md(asked)).toContain('## Pricing and packaging');
  });

  it('a delete asked to propose is a proposal too', () => {
    const doc = docOf(DOC);
    for (const el of getProseFragment(doc).toArray() as Y.XmlElement[]) claimSubtree(el, AGENT);
    const out = apply(doc, [
      { op: 'replace_block', blockId: idOf(doc, 'A line'), markdown: 'Reworded.', propose: true },
    ]);
    expect(out).toMatchObject({ suggested: 1 });
    rejectSuggestion(doc, out.outcomes[0]?.suggestionId as string);
    expect(md(doc)).toBe(md(docOf(DOC)).trimEnd());
  });
});

/**
 * A BLOCK'S ID IS THE SAME ID AFTER ITS REPLACEMENT IS ACCEPTED.
 *
 * Everything that addresses a block from outside the doc holds its id: a
 * comment's anchor, a meeting's claim on the heading it writes under. The
 * accept path empties the struck block and removes it, so without a handover
 * the replacement stands there under an id nobody has.
 */
describe('identity across an accepted whole-block proposal', () => {
  const FIXTURE_ID = '## Pricing\n\n- A bullet a person wrote\n';

  it('the replacement keeps the id of the block it replaced', () => {
    const doc = docOf(FIXTURE_ID);
    const blockId = idOf(doc, 'Pricing');
    const res = apply(doc, [
      { op: 'replace_block', blockId, markdown: '## Pricing and packaging', propose: true },
    ]);
    expect(res.suggested).toBe(1);
    // While it is pending the accepted text is unchanged: the offered words
    // are marked, so the outline does not read them yet.
    expect(md(doc)).toContain('## Pricing');

    acceptSuggestion(doc, res.outcomes[0]?.suggestionId as string);
    expect(md(doc)).toContain('## Pricing and packaging');
    expect(idOf(doc, 'Pricing and packaging')).toBe(blockId);
    // And no shell of the old block is left behind.
    expect(blockCount(doc)).toBe(2);
  });

  it('CONTROL: rejecting leaves the original block and its id alone', () => {
    const doc = docOf(FIXTURE_ID);
    const blockId = idOf(doc, 'Pricing');
    const res = apply(doc, [
      { op: 'replace_block', blockId, markdown: '## Pricing and packaging', propose: true },
    ]);
    rejectSuggestion(doc, res.outcomes[0]?.suggestionId as string);
    expect(md(doc)).toBe(md(docOf(FIXTURE_ID)));
    expect(idOf(doc, 'Pricing')).toBe(blockId);
  });

  it('CONTROL: an accepted whole-block DELETE still removes the block', () => {
    // There is no replacement to carry the id, so the handover must not keep
    // the block alive. Without this, "the id survives" could be met by never
    // removing anything.
    const doc = docOf(FIXTURE_ID);
    const person = twin(doc);
    const blockId = idOf(person, 'A bullet a person wrote');
    const res = applyBlockEdits(person, [{ op: 'delete_block', blockId }], {
      author: 'agent:someone-else',
      suggestionAuthor: SUGGESTER,
    });
    acceptSuggestion(person, res.outcomes[0]?.suggestionId as string);
    expect(md(person)).not.toContain('A bullet a person wrote');
    expect(readOutline(person).some((e) => e.id === blockId)).toBe(false);
  });
});

describe('a person’s .mdx blocks', () => {
  const IMPORT = "import Ferry from './ferry.tsx'";
  const TAG = '<Ferry stop="North" />';
  const propose = (at: number, markdown: string) => {
    const doc = new Y.Doc();
    const md0 = `${IMPORT}\n\n${TAG}\n`;
    getProseFragment(doc).insert(0, parseMarkdownBlocks(md0, { mdx: true }));
    ensureBlockIds(doc);
    const blockId = readOutline(doc)[at]?.id ?? '';
    const result = applyBlockEdits(doc, [{ op: 'replace_block', blockId, markdown }], {
      author: AGENT,
      suggestionAuthor: SUGGESTER,
      parse: { mdx: true },
    });
    return { doc, before: md0.trimEnd(), outcome: result.outcomes[0] };
  };

  it('take a proposal for a whole component, each version in a block of its own', () => {
    const { doc, before, outcome } = propose(1, '<Ferry stop="South" />');
    expect(outcome?.status).toBe('suggested');
    expect(md(doc)).toBe(before);
    expect(mdxFlowSources(getProseFragment(doc))).toEqual([IMPORT, TAG, '<Ferry stop="South" />']);
  });

  it('refuse one that repeats an import the doc has, and take one for a new name', () => {
    const again = propose(1, `${IMPORT}\n\n<Ferry stop="South" />`);
    expect(again.outcome).toMatchObject({ status: 'failed', error: 'suggest-failed' });
    expect(mdxFlowSources(getProseFragment(again.doc))).toEqual([IMPORT, TAG]);
    const fresh = propose(1, "import Pier from './pier.tsx'\n\n<Pier />");
    expect(fresh.outcome?.status).toBe('suggested');
  });

  it('refuse one for an import run, which would import a name twice', () => {
    const { doc, before, outcome } = propose(0, "import Ferry from './boat.tsx'");
    expect(outcome).toMatchObject({ status: 'failed', error: 'suggest-failed' });
    expect(outcome?.reason).toContain('find_and_replace');
    expect(md(doc)).toBe(before);
    expect(mdxFlowSources(getProseFragment(doc))).toEqual([IMPORT, TAG]);
  });
});
