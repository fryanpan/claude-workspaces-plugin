/**
 * Where a doc thread on a queue row opens: the doc at the comment.
 *
 * A markdown doc opens in the editor (`docs/`), a mock opens as the page it
 * is (`mockups/`), and an app opens the page the thread is pinned to
 * (`apps/`, the row's `pageUrl`), each with `?thread=` so the thread is
 * selected on arrival. Home's opener and the cross-board review both link
 * here, so the two cannot send the same row to different places.
 */
import { HELD_ROW_THREAD } from '@claude-workspaces/core';
import { pageThreadHref } from '@claude-workspaces/core/page-thread-link';
import type { ReviewThreadItem } from './board-review-model.ts';

export function docThreadHref(
  workspaceId: string,
  t: Pick<ReviewThreadItem, 'docId' | 'docType' | 'pageUrl' | 'threadId'>,
): string {
  const board = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const doc = encodeURIComponent(t.docId);
  // A held-comments row names no thread (`HELD_ROW_THREAD`): its comments
  // wait on the doc itself, so it opens the doc, where each wears its label
  // and an editor's release button. `?thread=held` would hunt for a thread
  // that does not exist and tell the reader the link is outdated.
  const held = t.threadId === HELD_ROW_THREAD;
  if (t.docType === 'app') {
    const app = `${board}/apps/${doc}/`;
    return held ? app : pageThreadHref(app, t.threadId, t.pageUrl);
  }
  // `docType` is absent on an older server's payload, which reads as `docs/`.
  const surface = t.docType === 'mockup' ? 'mockups' : 'docs';
  const href = `${board}/${surface}/${doc}`;
  return held ? href : pageThreadHref(href, t.threadId);
}
