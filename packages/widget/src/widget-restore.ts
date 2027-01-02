// Anchor leaves, not the `anchors` namespace — see widget-threads.ts.
import { resolve } from '@claude-workspaces/core/anchor/element';
import { DRAFTS_ARRIVED, draftKey, readDraft } from './draft-store.ts';
import { type CommentDraft, openComposer } from './widget-card.ts';
import { exitFeedbackMode, makeComposer, showComposer } from './widget-picker.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * Bring back the comment a reload interrupted (`draft-store.ts`): its
 * composer as it was, on the element its anchor finds, with the words in it. A
 * draft whose element this page no longer has still comes back, resting where
 * a card with no element rests, and posts on its anchor. A draft that had been
 * put down waits on its element again.
 *
 * Read at load, when the page's own content is there to resolve against, and
 * again when a sandboxed frame's drafts arrive from the page holding it.
 */
export function restoreDraft(el: FeedbackWidgetEl): void {
  const go = (): void => {
    const d = readDraft<CommentDraft>(draftKey('comment', el.opts.docId));
    if (!d?.t || !d.a || openComposer(el) || el.kept[0]) return;
    const r = resolve(d.a, { root: document });
    const t = r.ok ? (r.element as HTMLElement) : null;
    if (!t && !d.o) return;
    const c = makeComposer(el, d.a, t ?? document.createElement('p'), d.t);
    if (!d.o) {
      el.kept.push(c);
      return;
    }
    // Drafts can arrive after the reader armed a pick.
    exitFeedbackMode(el);
    showComposer(el, c);
  };
  if (document.readyState === 'complete') go();
  else addEventListener('load', go, { once: true });
  addEventListener(DRAFTS_ARRIVED, go);
}
