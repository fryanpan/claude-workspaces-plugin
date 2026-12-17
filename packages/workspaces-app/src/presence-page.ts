/**
 * `presence.js`: a share visitor's host page in the board's presence room,
 * so they appear on the mock or app, can follow, and can be followed (the
 * app state design's decision 2). The owner's host page loads the lead chat
 * (`lead-chat-page.ts`), which joins the room itself. A share visitor's,
 * member or not, loads no lead chat, so this is its only script of the
 * app's.
 */
import { ensureUserIdentity } from './identity-prompt.ts';
import { joinHostPagePresence } from './presence/mock-presence.ts';

const tag = document.querySelector<HTMLScriptElement>('script[data-presence-page]');
const workspaceId = tag?.dataset.workspaceId;
const docId = tag?.dataset.docId;
if (workspaceId && docId) {
  const storage = {
    get: (k: string) => localStorage.getItem(k),
    set: (k: string, v: string) => localStorage.setItem(k, v),
  };
  void ensureUserIdentity(null, storage, { suppressNamePrompt: true }).then((user) => {
    joinHostPagePresence(workspaceId, docId, user);
  });
}
