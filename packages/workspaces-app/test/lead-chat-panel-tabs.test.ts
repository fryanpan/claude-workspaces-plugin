/**
 * The lead chat as one tab of the page's right panel: behind another tab,
 * the agent button brings the chat forward rather than stopping its
 * listening; a tap on the Lead chat tab opens a closed chat the way the
 * agent button does; Close shuts the chat and every other module.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type LeadChatMount, mountLeadChat } from '../src/lead-chat/lead-chat-mount.ts';
import { LEAVE_EVENT } from '../src/lead-chat/lead-chat-view.ts';
import { whenPagePanel } from '../src/right-panel/page-panel.ts';
import { fakeClient, memoryStorage } from './lead-chat-mount-fakes.ts';
import { fakeVoice } from './lead-chat-voice-fakes.ts';

let mounted: LeadChatMount | null = null;
afterEach(() => {
  mounted?.destroy();
  mounted = null;
  document.body.innerHTML = '';
  sessionStorage.clear();
});

function mountWithComments(mode?: string) {
  const voice = fakeVoice();
  mounted = mountLeadChat({
    workspaceId: 'w-harbor',
    author: { id: 'known-alice', name: 'Alice', kind: 'known' },
    client: fakeClient().client,
    storage: memoryStorage(mode),
    voice: voice.seams,
    reducedMotion: () => true,
  });
  const { view } = mounted;
  const body = document.createElement('div');
  view.panel.add({ id: 'comments', label: 'Comments', icon: '', body, rank: 1 });
  const tab = (id: string) =>
    view.root.querySelector(`.rp-tab[data-tab="${id}"]`) as HTMLButtonElement;
  return { view, voice, tab };
}

describe('the lead chat beside another module', () => {
  it('opens on its tab from the agent button, and goes back to comments with one tap', () => {
    const { view, tab } = mountWithComments();
    view.panel.setOn('comments', true);
    expect(view.pane.hidden).toBe(false);
    view.button.click();
    expect(view.panel.showing('chat')).toBe(true);
    tab('comments').click();
    expect(view.panel.showing('comments')).toBe(true);
    expect(view.panel.showing('chat')).toBe(false);
  });

  it('behind the comments tab, the agent button brings the chat forward and leaves listening alone', () => {
    const { view, tab } = mountWithComments();
    view.button.click();
    const listening = view.button.dataset.listening;
    view.panel.setOn('comments', true);
    tab('comments').click();
    view.button.click();
    expect(view.panel.showing('chat')).toBe(true);
    expect(view.button.dataset.listening).toBe(listening);
  });

  it('opens a closed chat from its tab, as the agent button would', () => {
    const { view, tab } = mountWithComments();
    view.panel.setOn('comments', true);
    tab('chat').click();
    expect(view.panel.showing('chat')).toBe(true);
    expect(view.button.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes the chat and the comments with one Close, and the frame goes', () => {
    const { view } = mountWithComments();
    view.button.click();
    view.panel.setOn('comments', true);
    view.close.click();
    expect(view.panel.open()).toBe(false);
    expect(view.pane.hidden).toBe(true);
    // The voice chat the tap started goes on in the bar until the next tap.
    expect(view.bar.hidden).toBe(false);
    view.button.click();
    expect(view.bar.hidden).toBe(true);
    expect(view.button.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the frame open on the comments when only the chat closes', () => {
    const { view } = mountWithComments();
    view.panel.setOn('comments', true);
    view.button.click();
    view.button.click(); // stops listening; the chat stays open
    expect(view.pane.hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(view.panel.isOn('chat')).toBe(false);
    expect(view.panel.showing('comments')).toBe(true);
    expect(view.pane.hidden).toBe(false);
  });

  it('closes a panel holding only the comments without stopping listening in the voice bar', async () => {
    const { view, voice } = mountWithComments('voice');
    view.button.click();
    await new Promise((r) => setTimeout(r, 0));
    const listening = view.button.dataset.listening;
    expect(voice.mic.starts).toBe(1);
    view.panel.setOn('comments', true);
    view.close.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(view.panel.open()).toBe(false);
    expect(voice.mic.stops).toBe(0);
    expect(view.button.dataset.listening).toBe(listening);
    expect(view.bar.hidden).toBe(false);
  });

  it('making way for the page closes the open chat and keeps listening in the bar', async () => {
    const { view, voice } = mountWithComments();
    view.button.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(voice.mic.starts).toBe(1);
    view.pane.dispatchEvent(new Event(LEAVE_EVENT));
    expect(view.panel.open()).toBe(false);
    expect(voice.mic.stops).toBe(0);
    expect(view.bar.hidden).toBe(false);
  });

  it("builds when a page module was already waiting for the panel, as a doc page's comments are", () => {
    const body = document.createElement('div');
    whenPagePanel(document, (p) => {
      p.panel.add({ id: 'comments', label: 'Comments', icon: '', body, rank: 1 });
      p.panel.setOn('comments', true);
      return () => {};
    });
    mounted = mountLeadChat({
      workspaceId: 'w-harbor',
      author: { id: 'known-alice', name: 'Alice', kind: 'known' },
      client: fakeClient().client,
      storage: memoryStorage(),
      voice: fakeVoice().seams,
      reducedMotion: () => true,
    });
    const { view } = mounted;
    expect(view.panel.showing('comments')).toBe(true);
    expect(view.pane.hidden).toBe(false);
  });
});
