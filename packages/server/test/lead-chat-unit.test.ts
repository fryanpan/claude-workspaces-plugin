/**
 * The lead chat on its own: what a typed message sends the lead, how its
 * answer comes back (also after a restart), what a spoken turn to the lead
 * writes, and the log's own rules. The line is a fake that records frames;
 * the log is a real file under a temp dir.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeadChatFrame } from '@claude-workspaces/core/lead-chat';
import { LeadChat } from '../src/lead-chat/lead-chat.ts';
import { LeadChatLog, leadChatLogPath } from '../src/lead-chat/log.ts';
import {
  AgentConversation,
  type AgentLine,
  type AgentVoiceFrame,
} from '../src/spoken-reply/agent-conversation.ts';

const BRYAN = { id: 'known-bryan', name: 'Bryan' };
const WS = 'w-harbor';
const dirs: string[] = [];
/** One counter for every instance, as the server's random ids never repeat. */
let idSeq = 0;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(
  opts: { lead?: string | null; sent?: number | null; dataDir?: string; frozen?: boolean } = {},
) {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'cw-lead-chat-'));
  if (!opts.dataDir) dirs.push(dataDir);
  const frames: AgentVoiceFrame[] = [];
  const pages: LeadChatFrame[] = [];
  const line: AgentLine = {
    attached: () => ({ name: 'Riverbend' }),
    deliver: (f) => {
      if (opts.sent === null) return null;
      frames.push(f);
      return opts.sent ?? 1;
    },
  };
  let now = 1000;
  const lead = opts.lead === undefined ? 'riverbend-lead' : opts.lead;
  const chat = new LeadChat({
    log: new LeadChatLog(dataDir),
    line,
    leadOf: () => (lead ? { agentId: lead, name: 'Riverbend' } : null),
    broadcast: (_ws, f) => pages.push(f),
    newId: () => `id-${++idSeq}`,
    // A frozen clock is a fast machine: every step lands in one millisecond.
    now: () => (opts.frozen ? now : (now += 10)),
  });
  return { chat, frames, pages, dataDir, line };
}

describe('LeadChat', () => {
  it('sends a typed message to the lead alone, with the page it was typed on', () => {
    const { chat, frames, pages } = setup();
    const res = chat.post(WS, BRYAN, 'what is left on the intake form?', {
      surface: 'doc',
      docId: 'd-plan',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message).toMatchObject({ role: 'person', state: 'sent', via: 'chat' });
    expect(Object.keys(res.message)).not.toContain('queueId');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      event: 'voice.request',
      to: 'riverbend-lead',
      transcript: 'what is left on the intake form?',
      context: { surface: 'doc', docId: 'd-plan' },
      actor: { id: BRYAN.id, name: 'Bryan' },
    });
    expect(pages.map((p) => p.message.id)).toEqual([res.message.id]);
  });

  it('tells the lead whether a message was typed or dictated', () => {
    const { chat, frames } = setup();
    chat.post(WS, BRYAN, 'typed words');
    chat.post(WS, BRYAN, 'dictated words', undefined, 'voice');
    expect(frames.map((f) => [f.transcript, f.via])).toEqual([
      ['typed words', 'chat'],
      ['dictated words', 'voice'],
    ]);
  });

  it('hands the addressing judge the lead’s words and the person’s, never a board event', () => {
    const { chat, frames } = setup();
    chat.post(WS, BRYAN, 'did the checks pass?');
    chat.answer(WS, frames[0]?.queueId ?? '', 'They did.', 'riverbend-lead');
    chat.mirrorPrompt(WS, 'Riverbend', {
      typed: false,
      channel: { author: 'Bob', text: 'a comment' },
    });
    chat.mirrorTurnEnd(WS, 'Riverbend', 'Shall I merge?');
    chat.voiceTurn(WS, 'riverbend-lead', BRYAN, 'where are your shoes', '', 'not-for-agent');
    expect(chat.heardHistory(WS, 'riverbend-lead')).toEqual([
      { from: 'owner', text: 'did the checks pass?' },
      { from: 'agent', text: 'They did.' },
      { from: 'agent', text: 'Shall I merge?' },
    ]);
    expect(chat.heardHistory(WS, 'another-agent')).toBeUndefined();
  });

  it('hands the judge no mid-turn narration, which would push the question out', () => {
    const { chat } = setup();
    chat.post(WS, BRYAN, 'should I merge it?');
    const narration = (n: number) => ({
      id: `n-${n}`,
      role: 'agent' as const,
      author: { id: 'riverbend-lead', name: 'Riverbend' },
      text: `Reading file ${n}.`,
      ts: 0,
      via: 'terminal' as const,
    });
    for (const n of [1, 2, 3, 4]) chat.showMirrored(WS, narration(n), true);
    expect(chat.heardHistory(WS, 'riverbend-lead')).toEqual([
      { from: 'owner', text: 'should I merge it?' },
    ]);
  });

  it('records the lead’s answer once, and refuses one from another agent', () => {
    const { chat, frames, pages } = setup();
    const res = chat.post(WS, BRYAN, 'status?', undefined);
    const queueId = frames[0]?.queueId ?? '';
    expect(chat.answer(WS, queueId, 'Two fields left.', 'saltmarsh-helper')).toBe(false);
    expect(chat.answer('w-other', queueId, 'Two fields left.', 'riverbend-lead')).toBe(false);
    expect(chat.answer(WS, queueId, 'Two fields left.', 'riverbend-lead')).toBe(true);
    expect(chat.answer(WS, queueId, 'Again.', 'riverbend-lead')).toBe(false);
    const snap = chat.snapshot(WS);
    expect(snap.messages.map((m) => [m.role, m.text, m.state])).toEqual([
      ['person', 'status?', 'answered'],
      ['agent', 'Two fields left.', undefined],
    ]);
    expect(snap.messages[1]?.replyTo).toBe(res.ok ? res.message.id : '');
    expect(pages.at(-1)?.message.text).toBe('Two fields left.');
  });

  it('hands the lead the conversation so far with each message', () => {
    const { chat, frames } = setup();
    chat.post(WS, BRYAN, 'first', undefined);
    chat.answer(WS, frames[0]?.queueId ?? '', 'one', 'riverbend-lead');
    chat.post(WS, BRYAN, 'second', undefined);
    expect(frames[1]?.conversation).toEqual([
      { from: 'owner', text: 'first' },
      { from: 'agent', text: 'one' },
    ]);
  });

  it('says queued when the lead holds no stream, and no-lead when the seat is empty', () => {
    const away = setup({ sent: 0 }).chat.post(WS, BRYAN, 'hello', undefined);
    expect(away.ok && away.message.state).toBe('queued');
    const none = setup({ lead: null });
    const res = none.chat.post(WS, BRYAN, 'hello', undefined);
    expect(res.ok && res.message.state).toBe('no-lead');
    expect(none.frames).toHaveLength(0);
  });

  it('keeps the history and an open question across a restart', () => {
    const first = setup();
    first.chat.post(WS, BRYAN, 'still there?', undefined);
    const queueId = first.frames[0]?.queueId ?? '';
    const again = setup({ dataDir: first.dataDir });
    expect(again.chat.snapshot(WS).messages.map((m) => m.text)).toEqual(['still there?']);
    expect(again.chat.answer(WS, queueId, 'Yes.', 'riverbend-lead')).toBe(true);
    const third = setup({ dataDir: first.dataDir });
    expect(third.chat.snapshot(WS).messages.map((m) => [m.text, m.state])).toEqual([
      ['still there?', 'answered'],
      ['Yes.', undefined],
    ]);
  });

  it('writes a spoken turn to the lead, and its answer, into the same chat', () => {
    const { chat, line } = setup();
    let n = 0;
    const talk = new AgentConversation(line, WS, () => `vt-${++n}`, Date.now, {
      turn: (...a) => chat.voiceTurn(...a),
      replied: (...a) => chat.voiceReply(...a),
    });
    talk.address('riverbend-lead');
    const turn = talk.turn('read me the first one', { ...BRYAN, kind: 'known' });
    if (turn.kind !== 'sent') throw new Error(turn.kind);
    talk.replied(turn.queueId, 'Item one: the default country.');
    expect(chat.snapshot(WS).messages.map((m) => [m.role, m.via, m.text, m.state])).toEqual([
      ['person', 'voice', 'read me the first one', 'answered'],
      ['agent', undefined, 'Item one: the default country.', undefined],
    ]);
  });

  it('shows words judged not for the lead, sent to nobody, and keeps them across a restart', () => {
    const first = setup();
    let n = 0;
    const talk = new AgentConversation(first.line, WS, () => `vt-${++n}`, Date.now, {
      turn: (...a) => first.chat.voiceTurn(...a),
      replied: (...a) => first.chat.voiceReply(...a),
    });
    talk.address('riverbend-lead');
    talk.overheard('Can I go?', { ...BRYAN, kind: 'known' });
    expect(talk.recent()).toEqual([]);
    expect(first.chat.snapshot(WS).messages.map((m) => [m.via, m.text, m.state])).toEqual([
      ['voice', 'Can I go?', 'not-for-agent'],
    ]);
    const again = setup({ dataDir: first.dataDir });
    expect(again.chat.snapshot(WS).messages.map((m) => m.state)).toEqual(['not-for-agent']);
  });

  it('never hands the lead words judged not for it as part of the conversation', () => {
    const { chat, frames } = setup();
    chat.voiceTurn(WS, 'riverbend-lead', BRYAN, 'Can I go?', '', 'not-for-agent');
    chat.post(WS, BRYAN, 'status?', undefined);
    expect(frames[0]?.conversation).toEqual([]);
  });

  // Two of the speaker's pages heard one sentence: one page's judge turned it
  // down while the other page sent it. One row, showing what became of it.
  it('one sentence heard by two pages is one row, whichever page writes first', () => {
    const [doc, app] = [{}, {}];
    const docHeard = { span: { from: 1_000, to: 3_000 }, page: doc };
    const appHeard = { span: { from: 1_200, to: 3_300 }, page: app };
    const turnedDownFirst = setup();
    const a = turnedDownFirst.chat;
    a.voiceTurn(WS, 'riverbend-lead', BRYAN, 'yes go', '', 'not-for-agent', appHeard);
    a.voiceTurn(WS, 'riverbend-lead', BRYAN, 'Yes, go.', 'vt-1', 'sent', docHeard);
    a.voiceReply(WS, 'vt-1', 'Merging now.');
    const sentFirst = setup();
    const b = sentFirst.chat;
    b.voiceTurn(WS, 'riverbend-lead', BRYAN, 'Yes, go.', 'vt-1', 'sent', docHeard);
    b.voiceTurn(WS, 'riverbend-lead', BRYAN, 'yes go', '', 'not-for-agent', appHeard);
    b.voiceReply(WS, 'vt-1', 'Merging now.');
    for (const chat of [a, b]) {
      expect(chat.snapshot(WS).messages.map((m) => [m.role, m.text, m.state])).toEqual([
        ['person', 'Yes, go.', 'answered'],
        ['agent', 'Merging now.', undefined],
      ]);
    }
  });

  it('keeps every row of one page, and rows heard at another time or from another person', () => {
    const { chat } = setup();
    const ALICE = { id: 'known-alice', name: 'Alice' };
    const [doc, app] = [{}, {}];
    const at = (from: number, to: number, page: object) => ({ span: { from, to }, page });
    chat.voiceTurn(
      WS,
      'riverbend-lead',
      BRYAN,
      'Can I go?',
      '',
      'not-for-agent',
      at(0, 1_000, doc),
    );
    // The same page again within the slack: its own next turn, not a copy.
    chat.voiceTurn(WS, 'riverbend-lead', BRYAN, 'Merge it.', 'vt-1', 'sent', at(1_500, 2_500, doc));
    chat.voiceTurn(
      WS,
      'riverbend-lead',
      BRYAN,
      'Shoes on.',
      '',
      'not-for-agent',
      at(6_000, 7_000, app),
    );
    chat.voiceTurn(WS, 'riverbend-lead', ALICE, 'Where?', '', 'not-for-agent', at(500, 1_500, app));
    expect(chat.snapshot(WS).messages.map((m) => [m.text, m.state])).toEqual([
      ['Can I go?', 'not-for-agent'],
      ['Merge it.', 'sent'],
      ['Shoes on.', 'not-for-agent'],
      ['Where?', 'not-for-agent'],
    ]);
  });

  it('does not write a spoken talk with an agent other than the lead', () => {
    const { chat } = setup();
    chat.voiceTurn(WS, 'saltmarsh-helper', BRYAN, 'hi', 'vt-1', 'sent');
    chat.voiceReply(WS, 'vt-1', 'hello');
    expect(chat.snapshot(WS).messages).toEqual([]);
  });
});

describe('the mirror of the lead’s session', () => {
  it('knows the lead by the id its name attaches under, or by the name it attached with', () => {
    const byId = setup({ lead: 'agent-riverbend-lead' }).chat;
    expect(byId.isLead(WS, 'Riverbend Lead')).toBe(true);
    const byName = setup().chat;
    expect(byName.isLead(WS, 'Riverbend')).toBe(true);
    expect(byName.isLead(WS, 'Saltmarsh Helper')).toBe(false);
    expect(setup({ lead: null }).chat.isLead(WS, 'Riverbend')).toBe(false);
  });

  it('never hands the lead its own mirrored rows as conversation, and sends them nowhere', () => {
    const { chat, frames } = setup();
    expect(chat.mirrorPrompt(WS, 'Riverbend', { typed: true, text: 'typed here' })).toBe(true);
    chat.mirrorPrompt(WS, 'Riverbend', {
      typed: false,
      channel: { author: 'Alice', text: 'commented on the plan' },
    });
    expect(chat.mirrorTurnEnd(WS, 'Riverbend', 'Done for now.')).toBe(true);
    expect(frames).toEqual([]);
    chat.post(WS, BRYAN, 'next?', undefined);
    expect(frames[0]?.conversation).toEqual([]);
  });

  it('does not show a closing message twice when it is the turn’s answer', () => {
    const { chat, frames } = setup();
    chat.post(WS, BRYAN, 'status?', undefined);
    chat.answer(WS, frames[0]?.queueId ?? '', 'Two fields left.', 'riverbend-lead');
    expect(chat.mirrorTurnEnd(WS, 'Riverbend', 'Two fields left.')).toBe(false);
    expect(chat.mirrorTurnEnd(WS, 'Riverbend', 'Two fields left. Filed the rest.')).toBe(true);
    expect(chat.snapshot(WS).messages.map((m) => m.text)).toEqual([
      'status?',
      'Two fields left.',
      'Two fields left. Filed the rest.',
    ]);
  });

  it('keeps a message acked mid-turn for the next turn, even in the millisecond the turn began', () => {
    const { chat, frames } = setup({ frozen: true });
    chat.mirrorPrompt(WS, 'Riverbend', { typed: true, text: 'Tidy the Saltmarsh docs' });
    const sent = chat.post(WS, BRYAN, 'Also the Riverbend notes?', undefined);
    if (!sent.ok) throw new Error('post failed');
    const queueId = frames[0]?.queueId ?? '';
    expect(chat.received(WS, queueId)).toBe(true);
    const state = () => chat.snapshot(WS).messages.find((m) => m.id === sent.message.id)?.state;
    chat.mirrorTurnEnd(WS, 'Riverbend', 'Saltmarsh docs tidied.');
    expect(state()).toBe('received');
    chat.mirrorPrompt(WS, 'Riverbend', {
      typed: false,
      channel: { author: 'Bryan', text: '[voice.request] by Bryan', queueId },
    });
    chat.mirrorTurnEnd(WS, 'Riverbend', 'Riverbend notes done too.');
    expect(state()).toBe('done');
  });

  it('marks a message done at the end of the turn whose prompt delivered it', () => {
    const { chat, frames } = setup({ frozen: true });
    const sent = chat.post(WS, BRYAN, 'And Riverbend?', undefined);
    if (!sent.ok) throw new Error('post failed');
    chat.mirrorPrompt(WS, 'Riverbend', {
      typed: false,
      channel: { author: 'Bryan', text: '[voice.request] by Bryan', queueId: frames[0]?.queueId },
    });
    chat.mirrorTurnEnd(WS, 'Riverbend', 'Riverbend is done.');
    expect(chat.snapshot(WS).messages.find((m) => m.id === sent.message.id)?.state).toBe('done');
  });

  it('moves only a message on this board to received, and only once', () => {
    const { chat, frames } = setup();
    chat.post(WS, BRYAN, 'status?', undefined);
    const queueId = frames[0]?.queueId ?? '';
    expect(chat.received('w-other', queueId)).toBe(false);
    expect(chat.received(WS, 'unknown')).toBe(false);
    expect(chat.received(WS, queueId)).toBe(true);
    expect(chat.received(WS, queueId)).toBe(false);
    expect(chat.snapshot(WS).messages[0]?.state).toBe('received');
  });
});

describe('LeadChatLog', () => {
  it('reads the latest line per id and skips a torn tail', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-lead-chat-log-'));
    dirs.push(dataDir);
    const log = new LeadChatLog(dataDir);
    const m = { id: 'a', role: 'person' as const, author: BRYAN, text: 'hi', ts: 1 };
    log.append(WS, { ...m, state: 'sent' });
    log.append(WS, { ...m, state: 'answered' });
    appendFileSync(leadChatLogPath(dataDir, WS) ?? '', '{"id":"b","role":');
    expect(log.load(WS).map((x) => [x.id, x.state])).toEqual([['a', 'answered']]);
  });

  it('names no file for an id that is not a board id', () => {
    expect(leadChatLogPath('/data', '../etc')).toBeNull();
    expect(
      new LeadChatLog('/data').append('../etc', {
        id: 'a',
        role: 'person',
        author: BRYAN,
        text: 'x',
        ts: 1,
      }),
    ).toBe(false);
  });

  it('reads only the tail of a long log', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-lead-chat-tail-'));
    dirs.push(dataDir);
    const log = new LeadChatLog(dataDir, 400);
    for (let i = 0; i < 20; i++) {
      log.append(WS, { id: `m${i}`, role: 'person', author: BRYAN, text: `line ${i}`, ts: i });
    }
    const ids = log.load(WS).map((x) => x.id);
    expect(ids.at(-1)).toBe('m19');
    expect(ids).not.toContain('m0');
  });
});
