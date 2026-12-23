/**
 * Home's section for review items on other servers: what `home-remotes.ts`
 * pulled, drawn inside `#landing-review` so the page's live swap
 * (`landing-live.ts`) redraws it with the review bar.
 *
 * Text only. Every field a remote sent goes through `escapeHtml` and nothing
 * else: no markdown, no HTML, no autolinking. The one link is a row's `href`,
 * which `readHomeFeed` has already narrowed to a path on that server's own
 * boards, and it is escaped into the attribute as well. When the config
 * names the board's project address (`linkBase`), the path is opened there,
 * since this server holds no live copy of a board another server holds. The
 * board's name links to its Home on that address too, and is plain text
 * without one: a relative link would open the archived copy here.
 *
 * **A row opens here.** `data-remote-item` carries the row's key, and the page's
 * script (`workspaces-app/src/landing-remote-item.ts`) draws the item's card
 * from what this server already holds, so a press never waits on the other
 * server. The link is for a new tab, and for a page whose script is not there.
 *
 * **Ranked rows join the goal view.** Team Lead ranks and tags a remote row
 * by its feed key (`routes/review-queue.ts`). `remotePlacedItems` turns each
 * row with a rank or tag that counts into a goal-view item, and
 * `mergeRemotePlaced` folds them into the local queue: ranked rows among the
 * ranked in rank order, tag-only rows at their board's place in the project
 * order (`review-plan.ts`), which the boxes here follow too. Once the goal
 * view draws (any tag Home can show), a placed row leaves this box, so it
 * appears once; until then the review bar draws local groups only and every
 * remote row stays here. A rank on a row the feed stops listing simply has
 * nothing to attach to on the next pull.
 */
import { escapeHtml } from '@claude-workspaces/core';
import { type BlockingOrderItem, blockingParts } from './cross-review-queue.ts';
import { type HomeRemotesConfig, remoteHostsOf } from './home-remotes-config.ts';
import type { RemoteBoardView } from './home-remotes.ts';
import { type GoalReviewItem, hasGoalTags } from './landing-goals.ts';
import type { LandingReview } from './landing-review.ts';
import { agoText } from './landing-review.ts';
import type { LandingWorkspaceInput } from './landing.ts';
import type { PlanBoardInput } from './review-plan.ts';

/** The boards other servers hold, as the project ranking reads them. Read from
 *  the config and the last feed kept, so a server that is down keeps its
 *  boards' places and delays nothing. */
export function remotePlanBoards(
  boards: readonly RemoteBoardView[],
  config: HomeRemotesConfig,
): PlanBoardInput[] {
  return boards.map((b) => ({
    id: b.boardId,
    name: b.boardName,
    lastActivity: b.lastActivity ?? 0,
    remote: remoteHostsOf(config, b.boardId),
  }));
}

/** `boards` in the project order the page's list shows. */
export function inProjectOrder(
  boards: readonly RemoteBoardView[],
  rankOf: ReadonlyMap<string, number>,
): RemoteBoardView[] {
  const rank = (b: RemoteBoardView) => rankOf.get(b.boardId) ?? Number.MAX_SAFE_INTEGER;
  return [...boards].sort((a, b) => rank(a) - rank(b));
}

/**
 * The project list with every board another server holds added to it. The
 * routing table says who holds a board, so a live copy of one here gives way
 * to the remote's row. A retired copy stays in its fold, and lends its name
 * until the remote has been read once.
 */
export function withRemoteBoards(
  local: readonly LandingWorkspaceInput[],
  boards: readonly RemoteBoardView[],
): LandingWorkspaceInput[] {
  const here = new Map(local.map((w) => [w.id, w]));
  const held = new Set(boards.map((b) => b.boardId));
  return [
    ...local.filter((w) => w.retired || !held.has(w.id)),
    ...boards.map((b) => ({
      id: b.boardId,
      name: b.boardName === b.boardId ? (here.get(b.boardId)?.name ?? b.boardName) : b.boardName,
      lastActivity: b.lastActivity ?? 0,
      remote: { reached: b.reached, ...(b.linkBase ? { linkBase: b.linkBase } : {}) },
    })),
  ];
}

/** What `remotePlacedItems` reads of the lead's ranks (`review-ranks.ts`). */
export interface RemoteRankReader {
  rankOf(key: string, workspaceId: string): number | undefined;
  goalOf(key: string, workspaceId: string): string | undefined;
}

/** The task a remote row belongs to, read off its key: a ticket item's
 *  `task-review:<task>:<item>` or a task thread's `task-thread:task:<task>:…`. */
function remoteTaskOf(row: RemoteBoardView['rows'][number], boardId: string): string | undefined {
  const parts = row.key.slice(boardId.length + 1).split(':');
  if (row.kind === 'task-review' && parts[0] === 'task-review') return parts[1] || undefined;
  if (row.kind === 'task-thread' && parts[0] === 'task-thread' && parts[1] === 'task') {
    return parts[2] || undefined;
  }
  return undefined;
}

/** Every remote row the lead has ranked or tagged, as a goal-view item. As
 *  `applyLeadRanks` does here, a row rides at the best rank of itself and
 *  every row after it on the same task (the feed is in queue order, which on
 *  one task is filing order), so ranking a task's second ask brings its
 *  first along ahead of it. */
export function remotePlacedItems(
  boards: readonly RemoteBoardView[],
  ranks: RemoteRankReader,
): GoalReviewItem[] {
  const out: GoalReviewItem[] = [];
  for (const b of boards) {
    // A remote names only items on its own boards (`findRemoteRow`).
    const rows = b.rows.filter((r) => r.key.startsWith(`${b.boardId}:`));
    const effective = rows.map((r) => ranks.rankOf(r.key, b.boardId));
    const bestAfter = new Map<string, number>();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const taskId = row ? remoteTaskOf(row, b.boardId) : undefined;
      if (!taskId) continue;
      const own = effective[i];
      const after = bestAfter.get(taskId);
      const best = own === undefined ? after : after === undefined ? own : Math.min(own, after);
      if (best === undefined) continue;
      effective[i] = best;
      bestAfter.set(taskId, best);
    }
    rows.forEach((r, i) => {
      const leadRank = effective[i];
      const goalTag = ranks.goalOf(r.key, b.boardId);
      if (leadRank === undefined && goalTag === undefined) return;
      out.push({
        workspaceId: b.boardId,
        project: b.boardName,
        key: r.key,
        ask: r.ask,
        title: r.title,
        since: r.since,
        remote: true,
        ...(r.href ? { href: `${b.linkBase ?? ''}${r.href}` } : {}),
        ...(leadRank !== undefined ? { leadRank } : {}),
        ...(goalTag !== undefined ? { goalTag } : {}),
      });
    });
  }
  return out;
}

/** The local queue with the placed remote rows folded in: every ranked item
 *  in rank order (local first on a tie), then the local asks that stop work,
 *  then the rest of the local unranked with each remote row that carries a tag
 *  and no rank at its board's place in the project order. */
export function mergeRemotePlaced<T extends GoalReviewItem & BlockingOrderItem>(
  local: readonly T[],
  remote: readonly GoalReviewItem[],
  rankOf: ReadonlyMap<string, number>,
): (T | GoalReviewItem)[] {
  if (remote.length === 0) return [...local];
  const parts = blockingParts(local);
  const rankedRemote = remote
    .filter((i) => i.leadRank !== undefined)
    .sort((a, b) => (a.leadRank ?? 0) - (b.leadRank ?? 0));
  const ranked: (T | GoalReviewItem)[] = [];
  let at = 0;
  for (const item of parts.ranked) {
    while (at < rankedRemote.length && (rankedRemote[at]?.leadRank ?? 0) < (item.leadRank ?? 0)) {
      ranked.push(rankedRemote[at++] as GoalReviewItem);
    }
    ranked.push(item);
  }
  ranked.push(...rankedRemote.slice(at));
  const place = (i: GoalReviewItem) => rankOf.get(i.workspaceId) ?? Number.MAX_SAFE_INTEGER;
  // A stable sort: `rest` is in project order already, and a tie keeps local first.
  const rest = [...parts.rest, ...remote.filter((i) => i.leadRank === undefined)].sort(
    (a, b) => place(a) - place(b),
  );
  return [...ranked, ...parts.rising, ...rest];
}

/** The remote rows the review bar already draws, which this box leaves out. */
export function placedRemoteKeys(review: LandingReview): Set<string> {
  if (!hasGoalTags(review.items, review.goals ?? [])) return new Set();
  return new Set(review.items.flatMap((i) => (i.remote && i.key ? [i.key] : [])));
}

function renderRow(row: RemoteBoardView['rows'][number], now: number, linkBase = ''): string {
  const title = escapeHtml(row.title);
  const opens = `data-remote-item="${escapeHtml(row.key)}"`;
  const head = row.href
    ? `<a class="rr-title" href="${escapeHtml(`${linkBase}${row.href}`)}" ${opens}>${title}</a>`
    : `<button type="button" class="rr-title" ${opens}>${title}</button>`;
  const ask = row.ask ? `<span class="rr-ask">${escapeHtml(row.ask)}</span>` : '';
  const by = row.askedBy ? `${escapeHtml(row.askedBy)} · ` : '';
  return `<li class="rr">${head}${ask}<span class="rr-by">${by}${agoText(row.since, now)}</span></li>`;
}

function renderBoard(b: RemoteBoardView, now: number, placed: ReadonlySet<string>): string {
  const shown = b.rows.filter((r) => !placed.has(r.key));
  const notes: string[] = [];
  if (b.reached === null) notes.push('Not read yet.');
  if (b.reached === false) {
    notes.push(shown.length > 0 ? 'Not reached; these are the last items read.' : 'Not reached.');
  }
  if (b.dropped > 0) notes.push(`${b.dropped} item${b.dropped === 1 ? '' : 's'} refused.`);
  if (b.linksRefused > 0) {
    notes.push(`${b.linksRefused} link${b.linksRefused === 1 ? '' : 's'} removed.`);
  }
  if (shown.length === 0 && notes.length === 0) return '';
  const rows =
    shown.length > 0 ? `<ul>${shown.map((r) => renderRow(r, now, b.linkBase)).join('')}</ul>` : '';
  const note = notes.length > 0 ? `<p class="rb-note">${notes.join(' ')}</p>` : '';
  const name = b.linkBase
    ? `<a class="rb-link" href="${escapeHtml(`${b.linkBase}/workspaces/${encodeURIComponent(b.boardId)}/home`)}">${escapeHtml(b.boardName)}</a>`
    : escapeHtml(b.boardName);
  return `<section class="rb"><h3 class="rb-name">${name} <span class="qn">${shown.length}</span></h3>${note}${rows}</section>`;
}

/** The section, or nothing when no remote board has anything to show.
 *  `placed` names rows the goal view above already draws. */
export function renderRemoteReview(
  boards: readonly RemoteBoardView[],
  now = Date.now(),
  placed: ReadonlySet<string> = new Set(),
): string {
  const parts = boards.map((b) => renderBoard(b, now, placed)).filter((s) => s !== '');
  if (parts.length === 0) return '';
  return `<div class="remote-review"><h2 class="alltitle">On other servers</h2>${parts.join('')}</div>`;
}

export const LANDING_REMOTE_CSS = `
.remote-review{border:1px solid var(--home-panel-line);border-radius:10px;padding:12px 14px;margin:0 0 18px}
.remote-review .rb{margin:8px 0 0}
.rb-name{font-size:13px;font-weight:600;color:var(--home-fg);margin:0 0 4px}
.rb-note{color:var(--home-fg-soft);font-size:13px;margin:0 0 4px}
.remote-review ul{list-style:none;margin:0;padding:0}
.rr{display:flex;flex-direction:column;gap:2px;padding:6px 0;border-top:1px solid var(--home-panel-rule);overflow-wrap:anywhere}
.rr-title{font-size:14px;font-weight:600;color:var(--home-fg)}
a.rr-title,button.rr-title,a.rb-link{color:var(--home-link)}
button.rr-title{align-self:flex-start;padding:0;border:0;background:none;font-family:inherit;text-align:left;cursor:pointer}
.rr-ask{font-size:13px;color:var(--home-fg);white-space:pre-wrap}
.rr-by{font-size:12px;color:var(--home-fg-faint)}
`;
