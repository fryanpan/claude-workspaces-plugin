/**
 * The board's Messages tab is always shown (Bryan, 8 Dec), so a reader with
 * no chat yet can tap it. The tap opens the chat on a line that says where
 * they stand, not on a blank pane and not on an invitation to ask a lead
 * they cannot write to.
 *
 * Driven through the real mount and the real Messages wiring; only the
 * board's chat client is a fake, holding the state the server would send.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { wireMessagesNav } from '../src/board/board-messages-nav.ts';
import type { DmClient } from '../src/lead-chat/dm-client.ts';
import type { LeadChatClient, LeadChatState } from '../src/lead-chat/lead-chat-client.ts';
import { type LeadChatMount, mountLeadChat } from '../src/lead-chat/lead-chat-mount.ts';
import { fakeVoice } from './lead-chat-voice-fakes.ts';

const LEAD = { agentId: 'harborlight-lead', name: 'Harborlight Lead' };

function client(state: LeadChatState): LeadChatClient {
  return {
    state: () => state,
    onChange: () => {},
    onLeadLine: () => {},
    onTaskChange: () => {},
    uploadFile: async () => ({ ok: false, error: 'offline' }),
    loadOlder: async () => {},
    send: async () => ({ ok: false, error: 'not in this test' }),
    meeting: async () => ({ ok: false, error: 'not in this test' }),
    close() {},
  };
}

/** No direct-message channels: the reader has nothing to read anywhere. */
function noChannels(): DmClient {
  return {
    state: () => ({
      ready: true,
      me: null,
      channels: [],
      messages: new Map(),
      loaded: new Set(),
      unread: new Set(),
    }),
    onChange: () => {},
    show: async () => {},
    send: async () => false,
    seen: () => {},
    watching: () => {},
    close() {},
  };
}

let mounted: LeadChatMount | null = null;
afterEach(() => {
  mounted?.destroy();
  mounted = null;
  document.body.innerHTML = '';
  sessionStorage.clear();
});

function openWithNoChat(state: Partial<LeadChatState>) {
  mounted = mountLeadChat({
    workspaceId: 'w-harbor',
    author: { id: 'known-alice', name: 'Alice', kind: 'known' },
    client: client({
      lead: LEAD,
      messages: [],
      canTalk: false,
      loaded: true,
      meeting: null,
      more: false,
      loadingOlder: false,
      ...state,
    }),
    dm: noChannels(),
    storage: null,
    voice: fakeVoice().seams,
    reducedMotion: () => true,
  });
  const button = document.createElement('button');
  button.innerHTML = '<span class="board-nav-dot"></span>';
  document.body.append(button);
  wireMessagesNav(button, mounted);
  // The agent button's host: drawn only for a reader with a chat to open.
  const agent = document.querySelector<HTMLElement>('[data-lead-chat="button"]');
  return { button, view: mounted.view, agent };
}

const shown = (el: Element | null | undefined): boolean => !!el && !(el as HTMLElement).hidden;

describe('Messages with no chat yet', () => {
  it('a member who cannot write to the lead is told so, with no composer', () => {
    const { button, view, agent } = openWithNoChat({});
    // CONTROL: this reader really has no chat to open.
    expect(agent?.hidden).toBe(true);
    expect(button.hidden).toBe(false);
    expect(view.pane.hidden).toBe(true);

    button.click();
    expect(view.pane.hidden).toBe(false);
    expect(view.list.querySelector('.lc-empty')?.textContent).toBe('No messages for you yet.');
    expect(shown(view.pane.querySelector('.lc-readonly'))).toBe(true);
    expect(view.pane.querySelector('.lc-readonly')?.textContent).toContain('owner');
    // Not invited to ask a lead they cannot reach.
    expect(view.list.textContent).not.toContain('Ask ');

    button.click();
    expect(view.pane.hidden).toBe(true);
  });

  it('while the chat is still loading, it says so rather than "no lead yet"', () => {
    const { button, view } = openWithNoChat({ lead: null, loaded: false });
    button.click();
    expect(view.pane.hidden).toBe(false);
    expect(view.list.querySelector('.lc-empty')?.textContent).toBe('Loading messages…');
    expect(view.list.textContent).not.toContain('no lead');
  });

  it('a first read that failed says so, and the retry is on its way', () => {
    const { button, view } = openWithNoChat({ lead: null, loaded: false, failed: true });
    button.click();
    expect(view.list.querySelector('.lc-empty')?.textContent).toBe(
      'Messages did not load. Trying again…',
    );
  });

  it('the owner still gets the invitation to ask the lead', () => {
    // CONTROL for the two above: the same empty list, for a reader who can talk.
    const { button, view } = openWithNoChat({ canTalk: true });
    button.click();
    expect(view.list.querySelector('.lc-empty')?.textContent).toContain(
      'Ask Harborlight Lead anything',
    );
  });
});
