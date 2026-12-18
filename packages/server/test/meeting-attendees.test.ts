/**
 * Which calendar event a meeting is, and the names it offers. Every event is
 * invented; nothing here reaches a calendar.
 */
import { describe, expect, it } from 'bun:test';
import {
  type MeetingEvent,
  createMeetingAttendees,
  matchMeetingEvents,
  parseMeetingEvent,
} from '../src/meeting-attendees.ts';

const AT = Date.parse('2026-12-18T10:00:00Z');
const MIN = 60_000;
const mail = (who: string): string => [who, 'harborlight.test'].join('@');

/** A Google event `from`..`to` minutes around the start of the recording. */
function event(title: string, over: Record<string, unknown> = {}, from = -5, to = 25) {
  return {
    summary: title,
    start: { dateTime: new Date(AT + from * MIN).toISOString() },
    end: { dateTime: new Date(AT + to * MIN).toISOString() },
    attendees: [{ email: mail('alice'), displayName: 'Alice' }],
    ...over,
  };
}

const parsed = (...raws: unknown[]): MeetingEvent[] =>
  raws.map((raw, i) => {
    const e = parseMeetingEvent(raw, { joinId: `ev-${i}` });
    if (!e) throw new Error('expected an event');
    return e;
  });
const titles = (events: MeetingEvent[], meeting: Parameters<typeof matchMeetingEvents>[1]) =>
  matchMeetingEvents(events, meeting).events.map((e) => e.title);

describe('the names on an event', () => {
  it('are the given names, without rooms, without anyone who declined, and never an address', () => {
    const e = parseMeetingEvent(
      event('Saltmarsh review', {
        attendees: [
          { email: mail('alice'), displayName: 'Alice', self: true, responseStatus: 'accepted' },
          { email: mail('bob.riverbend2') },
          { email: mail('bob'), displayName: mail('bob'), responseStatus: 'needsAction' },
          { email: mail('gone'), displayName: 'Harborlight', responseStatus: 'declined' },
          { email: mail('room'), displayName: 'Big room', resource: true },
        ],
      }),
    );
    expect(e?.names).toEqual(['Alice', 'Bob Riverbend', 'Bob']);
    expect(JSON.stringify(e?.names)).not.toContain('@');
  });

  it('come from no event that was cancelled or lasts all day', () => {
    expect(parseMeetingEvent(event('Saltmarsh', { status: 'cancelled' }))).toBeNull();
    expect(
      parseMeetingEvent({
        ...event('Saltmarsh'),
        start: { date: '2026-12-18' },
        end: { date: '2026-12-19' },
      }),
    ).toBeNull();
    expect(parseMeetingEvent(null)).toBeNull();
  });
});

describe('which event the meeting is', () => {
  it('is one running when the recording started, or about to', () => {
    const events = parsed(
      event('Over', {}, -60, 0),
      event('Running'),
      event('Starts soon', {}, 5, 35),
      event('Later', {}, 30, 60),
    );
    expect(titles(events, { at: AT })).toEqual(['Running', 'Starts soon']);
  });

  it('is the one whose Join opened the doc, before the one with the call link, before the title', () => {
    const events = parsed(
      event('Riverbend plan'),
      event('Harborlight sync', { hangoutLink: 'https://meet.example.com/abc-defg-hij' }),
      event('Saltmarsh review'),
    );
    const meeting = {
      at: AT,
      title: 'Riverbend plan, notes',
      meetingUrl: 'https://meet.example.com/ABC-defg-hij/?authuser=1',
      joined: (id: string) => id === 'ev-2',
    };
    expect(titles(events, meeting)).toEqual(['Saltmarsh review']);
    expect(titles(events, { ...meeting, joined: undefined })).toEqual(['Harborlight sync']);
    expect(titles(events, { at: AT, title: meeting.title })).toEqual(['Riverbend plan']);
    // Nothing ties it to any one of them: all three are offered.
    expect(titles(events, { at: AT, title: 'Notes' })).toHaveLength(3);
  });

  it('is never a private or declined event on its hour alone', () => {
    const url = 'https://meet.example.com/abc-defg-hij';
    const events = parsed(
      event('Private', { visibility: 'private', location: `Call: ${url}` }),
      event('Not going', { attendees: [{ self: true, responseStatus: 'declined' }] }),
    );
    expect(titles(events, { at: AT, title: 'Private' })).toEqual([]);
    expect(titles(events, { at: AT, meetingUrl: url })).toEqual(['Private']);
  });
});

describe('asking the calendar', () => {
  const rig = (raws: unknown[], title = '', meetingUrl = '') => {
    const state = { reads: 0, asked: 0, fail: false, now: AT, lines: [] as string[] };
    const attendees = createMeetingAttendees({
      eventsAt: async () => {
        state.reads += 1;
        if (state.fail) throw new Error(`refused for ${mail('alice')}`);
        return parsed(...raws);
      },
      connected: () => {
        state.asked += 1;
        return true;
      },
      describe: () => ({ title, meetingUrl }),
      now: () => state.now,
      log: (l) => state.lines.push(l),
    });
    return { state, attendees };
  };

  it('answers titles and names only, and reads once for a start and the menu after it', async () => {
    const { state, attendees } = rig([event('Saltmarsh'), event('Focus', { attendees: [] })]);
    const groups = await attendees.groups('d-1', AT);
    expect(groups).toEqual([{ title: 'Saltmarsh', names: ['Alice'] }]);
    await attendees.groups('d-1', AT + 2_000);
    expect(state.reads).toBe(1);
    state.now += 10 * MIN;
    await attendees.groups('d-1', AT);
    expect(state.reads).toBe(2);
  });

  it('counts who was invited only when the event is tied to this meeting', async () => {
    const two = event('Saltmarsh review', {
      attendees: [{ displayName: 'Alice' }, { displayName: 'Bob' }],
    });
    expect(await rig([two]).attendees.invited('d-1', AT)).toBeUndefined();
    expect(await rig([two], 'Saltmarsh review').attendees.invited('d-1', AT)).toBe(2);
    expect(await rig([two]).attendees.names('d-1', AT)).toEqual([]);
    expect(await rig([two], 'Saltmarsh review').attendees.names('d-1', AT)).toEqual([
      'Alice',
      'Bob',
    ]);
  });

  it('shows somebody from a share only the event whose call this is, whatever the doc is titled', async () => {
    const url = 'https://meet.example.com/abc-defg-hij';
    const raws = [event('Saltmarsh review', { hangoutLink: url })];
    expect(await rig(raws).attendees.groups('d-1', AT, true)).toEqual([]);
    expect(await rig(raws, 'Saltmarsh review').attendees.groups('d-1', AT, true)).toEqual([]);
    expect(await rig(raws, '', url).attendees.groups('d-1', AT, true)).toHaveLength(1);
  });

  it('offers nothing when the calendar fails, logs nothing it said, and asks again', async () => {
    const { state, attendees } = rig([event('Saltmarsh')]);
    state.fail = true;
    expect(await attendees.groups('d-1', AT)).toEqual([]);
    expect(state.lines).toEqual(['[meeting-attendees] the calendar could not be read']);
    state.fail = false;
    expect(await attendees.groups('d-1', AT)).toHaveLength(1);
  });

  it('asks whether a calendar is connected once a minute at most', () => {
    const { state, attendees } = rig([]);
    expect([attendees.connected(), attendees.connected()]).toEqual([true, true]);
    expect(state.asked).toBe(1);
    state.now += MIN;
    attendees.connected();
    expect(state.asked).toBe(2);
  });
});
