/**
 * What one walk of a doc costs in memory. A walk happens on every anchor, find
 * and block insert, so a walk that copies the text so far at each block makes
 * one edit to a large doc allocate hundreds of megabytes.
 */
import { type HeapProfiler, Session } from 'node:inspector';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getProseFragment, walkProse } from '../src/prose-fragment.ts';

const LINE = 'Alice reads the Harborlight tide chart at noon and Bob writes it down. '.repeat(4);

function docOf(texts: string[][]): Y.XmlFragment {
  const fragment = getProseFragment(new Y.Doc());
  fragment.insert(
    0,
    texts.map((pieces) => {
      const block = new Y.XmlElement('paragraph');
      block.insert(
        0,
        pieces.map((t) => new Y.XmlText(t)),
      );
      return block;
    }),
  );
  return fragment;
}

/** Bytes `run` allocated, kept or not, from the engine's sampling profiler. */
function allocatedBy(run: () => void): number {
  const session = new Session();
  session.connect();
  let profile: HeapProfiler.SamplingHeapProfile | undefined;
  session.post('HeapProfiler.startSampling', {
    samplingInterval: 4096,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  } as HeapProfiler.StartSamplingParameterType);
  // Workers are shared: a run that throws must not leave the sampling on.
  try {
    run();
  } finally {
    session.post('HeapProfiler.stopSampling', (err, res) => {
      if (!err) profile = res.profile;
    });
    session.disconnect();
  }
  if (!profile) throw new Error('the profiler answered nothing');
  const sum = (n: HeapProfiler.SamplingHeapProfileNode): number =>
    n.selfSize + n.children.reduce((total, child) => total + sum(child), 0);
  return sum(profile.head);
}

describe('walkProse', () => {
  it('allocates in step with the doc, not with its square', () => {
    const small = docOf(Array.from({ length: 400 }, () => [LINE]));
    const large = docOf(Array.from({ length: 3200 }, () => [LINE]));
    walkProse(small);
    const one = allocatedBy(() => walkProse(small));
    const eight = allocatedBy(() => walkProse(large));
    // Eight times the doc. A copy of the text so far at each block makes it 64.
    expect(one).toBeGreaterThan(0);
    expect(eight / one).toBeLessThan(20);
  });

  it('separates blocks once, wherever the line breaks before them came from', () => {
    const { plainText, segments } = walkProse(
      docOf([['Harborlight'], [], ['Riverbend\n', '\n'], ['Salt\n'], ['marsh\n\n'], ['Bob']]),
    );
    expect(plainText).toBe('Harborlight\n\nRiverbend\n\nSalt\n\n\nmarsh\n\nBob');
    for (const s of segments)
      expect(plainText.slice(s.docOffset, s.docOffset + s.length)).toBe(s.node.toString());
  });
});
