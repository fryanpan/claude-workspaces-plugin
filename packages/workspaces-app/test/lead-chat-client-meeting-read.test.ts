/**
 * The lead chat client keeps each meeting line the stream delivered while a
 * read or a post was out, so an answer taken before that line does not erase
 * it.
 */
import {
  LEAD_CHAT_MEETING_EVENT,
  LEAD_CHAT_MEETING_LINE_EVENT,
} from '@claude-workspaces/core/lead-chat';
import { describe, expect, it } from 'vitest';
import { createLeadChatClient } from '../src/lead-chat/lead-chat-client.ts';
import { FakeStream, settle } from './lead-chat-fake-stream.ts';

describe('the lead chat client, while a read is out', () => {
  it('keeps a meeting line heard while a read was out, whose answer predates it', async () => {
    // A page opened while its stream is still connecting reads twice: once at
    // once, and again when the stream opens. A line said in between reached
    // the page as a frame and was then wiped by the second read's answer,
    // taken before the line was said; the watching tab never showed it
    // (lead-chat-meeting-browser, CI, 25 Nov).
    const meeting = {
      id: 'lcm-1',
      startedAt: 1,
      by: { id: 'known-alice', name: 'Alice' },
      docId: 'd-salt',
      docTitle: 'Saltmarsh notes',
      notes: 'existing',
      source: 'mic',
      speakers: 'conversation',
      recorder: 'rec-1',
      people: [],
      lines: [],
    };
    const stream = new FakeStream('board');
    const answers: Array<(body: unknown) => void> = [];
    const client = createLeadChatClient({
      workspaceId: 'w-harbor',
      stream: stream as unknown as EventSource,
      fetch: (() =>
        new Promise<Response>((resolve) => {
          answers.push((body) => resolve(new Response(JSON.stringify(body))));
        })) as unknown as typeof fetch,
    });
    answers[0]?.({ lead: null, messages: [], canTalk: true, meeting });
    await settle();
    expect(client.state().meeting?.id).toBe('lcm-1');
    stream.fire('open');
    expect(answers).toHaveLength(2);
    const line = { turn: 0, who: 'Alice', text: 'The slipway opens at nine.', ts: 2 };
    stream.fire(LEAD_CHAT_MEETING_LINE_EVENT, { workspaceId: 'w-harbor', meeting: 'lcm-1', line });
    answers[1]?.({ lead: null, messages: [], canTalk: true, meeting });
    await settle();
    expect(client.state().meeting?.lines).toEqual([line]);
    // A read taken AFTER the line holds it already, and keeps it once.
    stream.fire('error');
    stream.fire('open');
    answers[2]?.({
      lead: null,
      messages: [],
      canTalk: true,
      meeting: { ...meeting, lines: [line] },
    });
    await settle();
    expect(client.state().meeting?.lines).toEqual([line]);
  });

  it('keeps a meeting line heard before the read that brings the meeting answers', async () => {
    const meeting = {
      id: 'lcm-1',
      startedAt: 1,
      by: { id: 'known-alice', name: 'Alice' },
      docId: 'd-salt',
      docTitle: 'Saltmarsh notes',
      notes: 'existing',
      source: 'mic',
      speakers: 'conversation',
      recorder: 'rec-1',
      people: [],
      lines: [],
    };
    const stream = new FakeStream('board');
    stream.readyState = 1;
    const answers: Array<(body: unknown) => void> = [];
    const client = createLeadChatClient({
      workspaceId: 'w-harbor',
      stream: stream as unknown as EventSource,
      fetch: (() =>
        new Promise<Response>((resolve) => {
          answers.push((body) => resolve(new Response(JSON.stringify(body))));
        })) as unknown as typeof fetch,
    });
    const line = { turn: 0, who: 'Bob', text: 'The ferry leaves at ten.', ts: 2 };
    stream.fire(LEAD_CHAT_MEETING_LINE_EVENT, { workspaceId: 'w-harbor', meeting: 'lcm-1', line });
    // Another meeting's line is not put on this one.
    stream.fire(LEAD_CHAT_MEETING_LINE_EVENT, {
      workspaceId: 'w-harbor',
      meeting: 'lcm-0',
      line: { ...line, turn: 1 },
    });
    answers[0]?.({ lead: null, messages: [], canTalk: true, meeting });
    await settle();
    expect(client.state().meeting?.lines).toEqual([line]);
  });

  /** A page showing the running meeting, whose `join` is still out. */
  async function joining() {
    const meeting = {
      id: 'lcm-1',
      startedAt: 1,
      by: { id: 'known-alice', name: 'Alice' },
      docId: 'd-salt',
      docTitle: 'Saltmarsh notes',
      notes: 'existing',
      source: 'mic',
      speakers: 'conversation',
      recorder: 'rec-1',
      people: [{ id: 'known-alice', name: 'Alice' }],
      lines: [],
    };
    const bob = { id: 'known-bob', name: 'Bob' };
    const joined = { ...meeting, people: [...meeting.people, bob] };
    const stream = new FakeStream('board');
    stream.readyState = 1;
    const answers: Array<(body: unknown) => void> = [];
    const client = createLeadChatClient({
      workspaceId: 'w-harbor',
      stream: stream as unknown as EventSource,
      fetch: (() =>
        new Promise<Response>((resolve) => {
          answers.push((body) => resolve(new Response(JSON.stringify(body))));
        })) as unknown as typeof fetch,
    });
    answers[0]?.({ lead: null, messages: [], canTalk: true, meeting });
    await settle();
    const done = client.meeting('join', bob, { id: 'lcm-1' });
    const say = (line: object) =>
      stream.fire(LEAD_CHAT_MEETING_LINE_EVENT, {
        workspaceId: 'w-harbor',
        meeting: 'lcm-1',
        line,
      });
    const tell = (m: object | null) =>
      stream.fire(LEAD_CHAT_MEETING_EVENT, { workspaceId: 'w-harbor', meeting: m });
    const answer = async () => {
      answers[1]?.({ meeting: joined });
      await done;
    };
    return { client, joined, say, tell, answer };
  }
  const line = { turn: 0, who: 'Alice', text: 'The slipway opens at nine.', ts: 2 };

  it('keeps a line said between a page joining the meeting and the answer to its join', async () => {
    // Every page that opens on a running meeting posts `join`, and the answer
    // is the meeting as it stood when the server took it. A line said right
    // after came by the stream first, and the answer then wiped it.
    const { client, joined, say, answer } = await joining();
    say(line);
    await answer();
    expect(client.state().meeting).toEqual({ ...joined, lines: [line] });
  });

  it('keeps the meeting the stream sent whole after the join went out', async () => {
    const { client, joined, say, tell, answer } = await joining();
    tell(joined);
    say(line);
    await answer();
    expect(client.state().meeting).toEqual({ ...joined, lines: [line] });
  });

  it('does not bring back a meeting that ended before its join was answered', async () => {
    const { client, tell, answer } = await joining();
    tell(null);
    await answer();
    expect(client.state().meeting).toBeNull();
  });
});
