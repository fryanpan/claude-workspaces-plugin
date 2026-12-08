/**
 * The board's Messages item opens and closes the lead chat, is shown whether
 * or not the reader has a chat yet, and wears a dot while a channel holds a
 * message the reader has not seen.
 */
import { describe, expect, it } from 'vitest';
import { wireMessagesNav } from '../src/board/board-messages-nav.ts';
import { buildShell } from '../src/board/board-shell.ts';
import type { LeadChatMount } from '../src/lead-chat/lead-chat-mount.ts';

function fakeChat() {
  const pane = document.createElement('section');
  pane.hidden = true;
  let tell: (m: { available: boolean; unread: boolean }) => void = () => {};
  const chat = {
    view: { pane },
    toggle() {
      pane.hidden = !pane.hidden;
    },
    onMessages(fn: typeof tell) {
      tell = fn;
    },
  } as unknown as LeadChatMount;
  return { chat, pane, tell: (m: { available: boolean; unread: boolean }) => tell(m) };
}

describe('the Messages item', () => {
  it('shows with no chat yet, toggles it, and carries the unread dot', () => {
    const button = document.createElement('button');
    button.hidden = true;
    button.innerHTML = '<span class="board-nav-dot"></span>';
    const { chat, pane, tell } = fakeChat();

    // CONTROL: it starts hidden, as a stale shell would draw it.
    expect(button.hidden).toBe(true);
    wireMessagesNav(button, chat);
    tell({ available: false, unread: false });
    expect(button.hidden).toBe(false);
    tell({ available: true, unread: true });
    expect(button.hidden).toBe(false);
    expect(button.querySelector('.board-nav-dot')?.classList.contains('on')).toBe(true);
    expect(button.getAttribute('aria-label')).toBe('Messages, unread');

    button.click();
    expect(pane.hidden).toBe(false);
    tell({ available: true, unread: false });
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.querySelector('.board-nav-dot')?.classList.contains('on')).toBe(false);
    button.click();
    expect(pane.hidden).toBe(true);
  });

  it('the board shell draws it, before any chat has loaded', () => {
    const root = document.createElement('div');
    document.body.append(root);
    buildShell(document, root, 'Harborlight', 'w-harbor');
    const button = root.querySelector<HTMLElement>('#board-nav-messages');
    // CONTROL: the shell drew the nav it sits in.
    expect(root.querySelectorAll('#board-nav [data-nav]').length).toBe(4);
    expect(button).not.toBeNull();
    expect(button?.hidden).toBe(false);
    root.remove();
  });
});
