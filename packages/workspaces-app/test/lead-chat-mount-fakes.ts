/**
 * A fake lead chat client and device storage, for tests that mount the chat
 * on a page with no network (`lead-chat-mount.test.ts`,
 * `lead-chat-panel-tabs.test.ts`).
 */
import type { LeadChatMessage } from '@claude-workspaces/core/lead-chat';
import type { LeadChatClient, LeadChatState } from '../src/lead-chat/lead-chat-client.ts';
import { LEAD_CHAT_MODE_KEY, type ModeStorage } from '../src/lead-chat/lead-chat-mode.ts';

export const LEAD = { agentId: 'harborlight-lead', name: 'Harborlight Lead' };

export function fakeClient(canTalk = true) {
  let state: LeadChatState = {
    lead: LEAD,
    messages: [],
    canTalk,
    loaded: true,
    meeting: null,
    more: false,
    loadingOlder: false,
  };
  const fns: Array<(s: LeadChatState) => void> = [];
  const sent: Array<{ text: string; via: string; context: unknown }> = [];
  let n = 0;
  const push = (m: LeadChatMessage) => {
    state = { ...state, messages: [...state.messages.filter((x) => x.id !== m.id), m] };
    for (const fn of fns) fn(state);
  };
  const client: LeadChatClient = {
    state: () => state,
    onChange: (fn) => {
      fns.push(fn);
    },
    onLeadLine: () => {},
    onTaskChange: () => {},
    uploadFile: async () => ({ ok: false, error: 'offline' }),
    loadOlder: async () => {},
    async send(text, author, context, via) {
      sent.push({ text, via, context });
      const m: LeadChatMessage = {
        id: `m${++n}`,
        role: 'person',
        author: { id: author.id, name: author.name },
        text,
        ts: n,
        via,
        state: 'sent',
      };
      push(m);
      return { ok: true, message: m };
    },
    async meeting() {
      return { ok: false, error: 'not in this test' };
    },
    close() {},
  };
  return { client, sent, push };
}

export function memoryStorage(mode?: string): ModeStorage {
  const m = new Map<string, string>(mode ? [[LEAD_CHAT_MODE_KEY, mode]] : []);
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}
