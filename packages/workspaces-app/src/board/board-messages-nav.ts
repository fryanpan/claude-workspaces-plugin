/**
 * The board's Messages item (M10): it opens the lead chat, the same view as
 * the agent button, and the chat's heading picks the channel. It is always
 * shown (Bryan, 8 Dec: "enable the messages button at the bottom on navbar
 * always"), so the bar's tabs never shift when a chat arrives; a reader with
 * nothing to read yet gets the chat's empty state. It carries a steady dot
 * while any channel holds a message they have not seen.
 */
import type { LeadChatMount } from '../lead-chat/lead-chat-mount.ts';

export function wireMessagesNav(button: HTMLElement | null, chat: LeadChatMount): void {
  if (!button) return;
  const dot = button.querySelector('.board-nav-dot');
  button.hidden = false;
  button.addEventListener('click', () => chat.toggle());
  chat.onMessages(({ unread }) => {
    dot?.classList.toggle('on', unread);
    button.setAttribute('aria-label', unread ? 'Messages, unread' : 'Messages');
    button.setAttribute('aria-expanded', String(!chat.view.pane.hidden));
  });
}
