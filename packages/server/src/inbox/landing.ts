/**
 * Incoming Messages for one front-page load: the rows, ranked against the
 * project order the page shows, drawn with their styles. `homeOrder` is what
 * they are ranked against, shared with the reader's read-back.
 *
 * The caller asks only for Bryan's own signed-in session (a person proof
 * naming the owner), so the lines never reach an agent fetching `/` from
 * this machine, a share visitor, or a member's list of their boards.
 */
import type { TaskStore } from '../tasks.ts';
import type { InboxConfig } from './config.ts';
import type { InboxLayoutInput } from './layout.ts';
import { INBOX_SECTION_CSS } from './section-css.ts';
import { renderInboxSection } from './section.ts';
import type { InboxStore } from './store.ts';
import type { InboxGoalRef } from './types.ts';

export interface HomeOrderDeps {
  store: Pick<InboxStore, 'list' | 'lastPass' | 'order'>;
  taskStore: Pick<TaskStore, 'getWorkspace'>;
  /** Board id → 1-based project rank, as the page's own project list. */
  rankOf: ReadonlyMap<string, number>;
  now?: number;
}

export interface InboxLandingDeps extends HomeOrderDeps {
  config: InboxConfig;
}

/** The rows and everything Home orders them by, for `layoutInbox`. */
export function homeOrder(deps: HomeOrderDeps): InboxLayoutInput {
  return {
    rows: deps.store.list(),
    projectRank: (ws) => deps.rankOf.get(ws),
    goalIndex: (ref) => {
      const goals = deps.taskStore.getWorkspace(ref.workspaceId)?.goals ?? [];
      const i = goals.findIndex((g) => g.id === ref.goalId);
      return i < 0 ? undefined : i;
    },
    lastPassAt: deps.store.lastPass()?.at,
    order: deps.store.order(),
    now: deps.now ?? Date.now(),
  };
}

/** The section's HTML with its stylesheet, or '' when there is no inbox. */
export function inboxSectionFor(deps: InboxLandingDeps): string {
  const html = renderInboxSection({
    ...homeOrder(deps),
    config: deps.config,
    goalTitle: (ref: InboxGoalRef) =>
      deps.taskStore.getWorkspace(ref.workspaceId)?.goals.find((g) => g.id === ref.goalId)?.title,
  });
  return html === '' ? '' : `<style>${INBOX_SECTION_CSS}</style>\n${html}`;
}
