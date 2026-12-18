/**
 * Whether a project machine's lead has ended its turn, judged from transcript
 * records (infra/project-machine/lead-idle.ts). The supervisor that acts on
 * it is `project-machine-lead-wake.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { stateIn } from '../../../infra/project-machine/lead-idle.ts';

const ORIGIN = { kind: 'channel', server: 'plugin:claude-workspaces:claude-workspaces' };

describe('whether the model has ended its turn (lead-idle.ts)', () => {
  const line = (type: string, message: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type, message, ...extra });
  const reply = (stop_reason: string | null, content: unknown[] = [{ type: 'text', text: 'ok' }]) =>
    line('assistant', { role: 'assistant', content, stop_reason });
  const prompt = line('user', { role: 'user', content: 'Riverbend asked a question' });
  const result = line('user', {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }],
  });

  it('is idle only on a reply that ended the turn', () => {
    // POSITIVE CONTROL: the end of a turn reads idle.
    expect(stateIn([prompt, reply('end_turn')])).toBe('idle');
    expect(stateIn([prompt, reply('tool_use', [{ type: 'tool_use', id: 'toolu_1' }])])).toBe(
      'busy',
    );
    expect(stateIn([reply('end_turn'), prompt])).toBe('busy');
    expect(stateIn([reply('tool_use', [{ type: 'tool_use' }]), result])).toBe('busy');
    expect(stateIn([result, reply('tool_use', [{ type: 'thinking' }])])).toBe('busy');
    expect(stateIn([result, reply(null)])).toBe('busy');
  });

  it('is busy on a tool call whatever its stop reason says', () => {
    expect(stateIn([reply('end_turn', [{ type: 'tool_use', id: 'toolu_1' }])])).toBe('busy');
    // A stop reason quoted inside a tool's input is not the message's.
    const quoted = line('assistant', {
      role: 'assistant',
      content: [{ type: 'tool_use', input: { stop_reason: 'end_turn' } }],
      stop_reason: 'tool_use',
    });
    expect(stateIn([quoted])).toBe('busy');
  });

  it('reads the other ends of a turn as idle, and skips records that are not turns', () => {
    // A tail with no turn records at all says nothing either way.
    expect(stateIn([])).toBe('unknown');
    expect(stateIn(['{"type":"queue-operation"}', 'not json'])).toBe('unknown');
    const interrupt = line('user', { role: 'user', content: '[Request interrupted by user]' });
    expect(stateIn([result, interrupt])).toBe('idle');
    const apiError = line(
      'assistant',
      { role: 'assistant', content: [] },
      { isApiErrorMessage: true },
    );
    expect(stateIn([prompt, apiError])).toBe('idle');
    // A subagent's reply, a note, or a line that is not JSON leaves the session as it was.
    const sub = line('assistant', { content: [], stop_reason: 'end_turn' }, { isSidechain: true });
    const note = line('user', { content: 'note' }, { isMeta: true });
    expect(stateIn([result, sub, note, '{"type":"progress"}', 'not json'])).toBe('busy');
  });

  it('is busy on a channel event or a prompt that joined the turn, and idle before a first turn', () => {
    const channel = line(
      'user',
      { role: 'user', content: '<channel source="x">' },
      { isMeta: true, origin: ORIGIN },
    );
    expect(stateIn([reply('end_turn'), channel])).toBe('busy');
    const joined = JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command' } });
    expect(stateIn([reply('end_turn'), joined])).toBe('busy');
    // A compact and a slash command in the middle of a turn do not end it.
    const compact = line('user', { content: 'Summary.' }, { isCompactSummary: true });
    const command = line('user', { content: '<command-name>/context</command-name>' });
    expect(stateIn([result, compact, command])).toBe('busy');
    expect(stateIn([reply('end_turn'), compact, command])).toBe('idle');
    // A turn an earlier session was in is not this one's.
    const old = line('user', { content: 'x' }, { timestamp: '2026-12-04T03:00:00Z' });
    expect(stateIn([old], Date.parse('2026-12-04T03:00:01Z'))).toBe('idle');
    expect(stateIn([old], Date.parse('2026-12-04T02:59:59Z'))).toBe('busy');
  });
});
