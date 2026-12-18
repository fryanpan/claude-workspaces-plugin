/**
 * An item another server holds, as the review card reads it: what it may
 * offer, and what it says when it offers nothing.
 */
import type { HomeItemShape, HomeRemoteItem } from '@claude-workspaces/core';
import { describe, expect, it } from 'vitest';
import { reviewReplyRequest, reviewSecretsRequest } from '../src/board/board-review-model.ts';
import {
  type RemoteState,
  answerableHere,
  remoteReviewItem,
  walkRemote,
} from '../src/reviews/remote-item-model.ts';

const item = (over: Partial<HomeRemoteItem> = {}): HomeRemoteItem => ({
  key: 'w-riverbend:task-review:t-1:r-1',
  kind: 'task-review',
  board: 'Riverbend',
  title: 'Riverbend notes',
  ask: 'Friday or Monday?',
  askedBy: 'Riverbend Bot',
  since: 1_790_000_000_000,
  href: 'https://riverbend.harborlight.test/workspaces/w-riverbend?task=t-1',
  content: { shape: 'decision', detail: 'Both work.', options: [{ id: 'fri', label: 'Friday' }] },
  reached: true,
  answering: 'here',
  ...over,
});
const still: RemoteState = { sending: false, gone: false, boxShown: false, said: '' };

describe('the card’s item', () => {
  it('has the question, detail and options, and no address for a local write', () => {
    const card = remoteReviewItem(item());
    expect(card.review).toMatchObject({
      headline: 'Friday or Monday?',
      detail: 'Both work.',
      options: [{ id: 'fri', label: 'Friday' }],
    });
    expect(card.thread).toBeUndefined();
    expect(card.decision).toBeUndefined();
    expect(reviewReplyRequest(card, 'Friday', 'fri')).toBeNull();
    expect(reviewSecretsRequest(card, [{ service: 'tides', value: 'x' }])).toBeNull();
  });
});

describe('whether it takes an answer', () => {
  it.each<HomeItemShape>(['secret', 'grant'])('never offers one for a %s', (shape) => {
    // Even when everything else about the item says it may be answered here.
    const it_ = item({ content: { shape, answerable: true }, answering: 'here' });
    expect(answerableHere(it_)).toBe(false);
    expect(walkRemote(it_, still)).toMatchObject({
      answer: 'none',
      status: 'Answer it on its own board.',
    });
  });

  it('offers one, holds it while sending or unsure, and says why', () => {
    expect(walkRemote(item(), still)).toMatchObject({ answer: 'open', status: '' });
    expect(walkRemote(item(), { ...still, sending: true })).toMatchObject({
      answer: 'held',
      status: 'Sending…',
    });
    const unsure = walkRemote(item({ answering: 'unconfirmed' }), still);
    expect(unsure.answer).toBe('held');
    expect(unsure.status).toContain('Not confirmed');
  });

  it('with no key, shows the link and says where to answer', () => {
    const view = walkRemote(item({ answering: 'no-key' }), still);
    expect(view).toMatchObject({ answer: 'none', status: 'Answer it on its own board.' });
    expect(view.href).toBe(item().href);
  });

  it('keeps a box that has been shown, so typed words are not lost', () => {
    const view = walkRemote(item({ answering: 'no-key' }), { ...still, boxShown: true });
    expect(view.answer).toBe('held');
  });
});

describe('what it says about the copy', () => {
  it('names a server that was not reached, and a copy with parts left out', () => {
    expect(walkRemote(item(), still).note).toBe('');
    expect(walkRemote(item({ reached: false }), still).note).toContain('was not reached');
    const cut = item({ content: { shape: 'review', cut: true } });
    expect(walkRemote(cut, still).note).toContain('left out');
  });
});
