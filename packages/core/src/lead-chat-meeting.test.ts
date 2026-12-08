import { describe, expect, it } from 'vitest';
import { addressesLead, upsertMeetingLine } from './lead-chat.ts';
import { parseMeetingClientMessage } from './meeting-parse.ts';

describe('a line said in a meeting', () => {
  it('reaches the lead only when it opens with "Lead,"', () => {
    expect(addressesLead('Lead, file a task to price the slipway.')).toBe(true);
    expect(addressesLead('lead: what is left on Riverbend?')).toBe(true);
    // The room talking, not an ask.
    expect(addressesLead('Lead the review, Alice.')).toBe(false);
    expect(addressesLead('Lead time is two weeks.')).toBe(false);
    expect(addressesLead('Leading with the ferry times.')).toBe(false);
    expect(addressesLead('Alice, can you lead the review?')).toBe(false);
    expect(addressesLead('Lead,')).toBe(false);
  });

  it('reaches the lead when it opens with "Claude" or "lead agent"', () => {
    expect(addressesLead('Claude, file a task to price the slipway.')).toBe(true);
    expect(addressesLead('Claude file a task for Riverbend.')).toBe(true);
    expect(addressesLead('claude: what is left on Harborlight?')).toBe(true);
    expect(addressesLead('Lead agent, what is left on Riverbend?')).toBe(true);
    expect(addressesLead('lead agent file it under Harborlight.')).toBe(true);
    // A mention mid-sentence is the room talking.
    expect(addressesLead('We could ask Claude about the ferry later.')).toBe(false);
    expect(addressesLead('Alice said the lead agent filed it.')).toBe(false);
    expect(addressesLead('Claudette runs the Harborlight desk.')).toBe(false);
    expect(addressesLead('Claude')).toBe(false);
    expect(addressesLead('Lead agents are on every board.')).toBe(false);
  });

  it('reaches the lead when it opens with "Team Lead," or the lead’s own name', () => {
    expect(addressesLead('Team Lead, what is left on Riverbend?')).toBe(true);
    expect(addressesLead('Hey Claude, file it under Harborlight.')).toBe(true);
    expect(addressesLead('Harborlight Lead, price the slipway.', 'Harborlight Lead')).toBe(true);
    expect(addressesLead('harborlight lead can you price it?', 'Harborlight Lead')).toBe(true);
    // A mention, or the name used as a subject, is the room talking.
    expect(addressesLead('Team lead time is two weeks.')).toBe(false);
    expect(addressesLead('The team lead role rotates.')).toBe(false);
    expect(addressesLead('Harborlight Lead said it was filed.', 'Harborlight Lead')).toBe(false);
    expect(addressesLead('So Claude said the ferry was late.')).toBe(false);
    expect(addressesLead('Harborlight Lead will be out Friday.', 'Harborlight Lead')).toBe(false);
    expect(addressesLead('Claude Code crashes when the iPad sleeps.')).toBe(false);
    expect(addressesLead('Harborlight Lead will you price it?', 'Harborlight Lead')).toBe(true);
    expect(addressesLead('Harborlight Lead please price it.', 'Harborlight Lead')).toBe(true);
    // CONTROL: the name counts only for the board whose lead it is.
    expect(addressesLead('Harborlight Lead, price the slipway.')).toBe(false);
  });

  it('replaces a revised turn in place and keeps turn order', () => {
    const a = upsertMeetingLine([], { turn: 1, who: 'Bob', text: 'second', ts: 2 });
    const b = upsertMeetingLine(a, { turn: 0, who: 'Alice', text: 'first', ts: 1 });
    const c = upsertMeetingLine(b, { turn: 1, who: 'Bob', text: 'second, revised', ts: 3 });
    expect(c.map((l) => l.text)).toEqual(['first', 'second, revised']);
  });
});

describe('the start frame’s notes field', () => {
  const start = { type: 'start', sampleRate: 16_000, encoding: 'pcm_s16le', mode: 'solo' };
  it('turns the note-taker off only for the literal false', () => {
    expect(parseMeetingClientMessage(JSON.stringify({ ...start, notes: false }))).toMatchObject({
      notes: false,
    });
    expect(parseMeetingClientMessage(JSON.stringify({ ...start, notes: 'no' }))).not.toHaveProperty(
      'notes',
    );
    expect(parseMeetingClientMessage(JSON.stringify(start))).not.toHaveProperty('notes');
  });
});
