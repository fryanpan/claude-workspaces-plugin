/**
 * Addresses near six board families' rows that no row names, for
 * `route-answers.test.ts` to record.
 *
 * Moving a family from hand-written Hono patterns onto its route-table rows
 * (`claimRows`) can only change addresses the old patterns matched and no row
 * names: those stop reaching the family and go straight to whatever is tried
 * next. The move is correct when the family declined every one of them, so
 * the next family answered anyway. Row addresses are already recorded, one
 * per (pattern, method); this file adds the addresses around them.
 *
 * FROZEN on purpose, and independent of the route table, as
 * `share-scope-probes.ts` is: the old patterns and the rows are written out
 * here as they stood before the move, so a later edit to the table or the
 * router cannot change what is asked.
 *
 * For each old pattern: one unrouted segment below it, two below a `/*`, and
 * a trailing slash. For each row: one unrouted segment below it, a trailing
 * slash, its last literal segment percent-encoded (Hono matches the decoded
 * path, the handlers and `matchRow` the raw one), and each parameter empty.
 */

/** The patterns the six families were registered on by hand before the move. */
export const OLD_HAND_PATTERNS: readonly string[] = [
  // routes/workspace-goals.ts
  '/workspaces/:ws/goals',
  '/workspaces/:ws/goals/*',
  // routes/dispatch-and-notes.ts, with prompt-marks.ts and lead-mirror.ts
  '/workspaces/:ws/dispatches',
  '/workspaces/:ws/dispatches/*',
  '/workspaces/:ws/tasks/:taskId/notes',
  '/workspaces/:ws/agents/:agent/*',
  // routes/workspace-library*.ts
  '/workspaces/:ws/library/*',
  // routes/workspace-delete.ts
  '/workspaces/:ws',
  // routes/review-files.ts
  '/workspaces/:ws/attachments/:setId/*',
  // routes/meetings-calendar.ts
  '/workspaces/:ws/docs/:docId/meetings',
  '/workspaces/:ws/docs/:docId/meetings/*',
  '/workspaces/:ws/docs/:docId/notes-method',
  '/workspaces/:ws/docs/:docId/meeting-bot',
  '/workspaces/:ws/calendar/events/:eventId/join',
  '/api/meeting-engines',
  '/api/calendar',
  '/api/calendar/*',
];

/** The same families' rows, as the table held them before the move. */
export const OLD_ROWS: readonly string[] = [
  // routes/workspace-delete.ts
  '/workspaces/:ws',
  // routes/workspace-goals.ts
  '/workspaces/:ws/goals',
  '/workspaces/:ws/goals/add',
  '/workspaces/:ws/goals/rename',
  '/workspaces/:ws/goals/reorder',
  '/workspaces/:ws/goals/:goalId/cascade',
  '/workspaces/:ws/goals/:goalId/archive',
  '/workspaces/:ws/goals/:goalId/restore',
  // routes/dispatch-and-notes.ts
  '/workspaces/:ws/dispatches',
  '/workspaces/:ws/dispatches/:taskId',
  '/workspaces/:ws/dispatches/:taskId/report',
  '/workspaces/:ws/tasks/:taskId/notes',
  '/workspaces/:ws/agents/:agent/notes',
  // routes/prompt-marks.ts
  '/workspaces/:ws/agents/:agent/prompts',
  // routes/lead-mirror.ts
  '/workspaces/:ws/agents/:agent/mirror',
  // routes/workspace-library.ts
  '/workspaces/:ws/library/items',
  '/workspaces/:ws/library/open',
  // routes/workspace-library-folders.ts
  '/workspaces/:ws/library/folders',
  '/workspaces/:ws/library/folders/:folderId/rename',
  '/workspaces/:ws/library/folders/:folderId/move',
  '/workspaces/:ws/library/folders/:folderId/archive',
  '/workspaces/:ws/library/folders/:folderId/unarchive',
  '/workspaces/:ws/library/docs/:docId/folder',
  // routes/workspace-library-views.ts
  '/workspaces/:ws/library/views',
  '/workspaces/:ws/library/stars',
  // routes/review-files.ts
  '/workspaces/:ws/attachments/:setId/threads',
  '/workspaces/:ws/attachments/:setId/grouped',
  '/workspaces/:ws/attachments/:setId/refresh',
  '/workspaces/:ws/attachments/:setId/groups',
  '/workspaces/:ws/attachments/:setId/files',
  '/workspaces/:ws/attachments/:setId/context-file',
  '/workspaces/:ws/attachments/:setId/editable-file',
  '/workspaces/:ws/attachments/:setId/tree',
  '/workspaces/:ws/attachments/:setId/raw',
  // routes/meetings-calendar.ts
  '/workspaces/:ws/docs/:docId/meetings',
  '/workspaces/:ws/docs/:docId/meetings/:meetingId',
  '/workspaces/:ws/docs/:docId/meetings/:meetingId/speakers',
  '/workspaces/:ws/docs/:docId/meetings/:meetingId/notes-cleanup',
  '/workspaces/:ws/docs/:docId/notes-method',
  '/workspaces/:ws/docs/:docId/meeting-bot',
  '/api/meeting-engines',
  '/api/calendar',
  '/api/calendar/events',
  '/api/calendar/google',
  '/api/calendar/google/connect',
  '/api/calendar/google/callback',
  '/workspaces/:ws/calendar/events/:eventId/join',
];

export const OFF_ROW_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

const UNROUTED = 'zz-unrouted';

/** `seg` with its first character percent-encoded: `add` → `%61dd`. */
function encodeFirst(seg: string): string {
  const hex = seg.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
  return `%${hex}${seg.slice(1)}`;
}

/**
 * Every probe address, as a template `route-answers.test.ts` fills like a
 * row's pattern, minus any that IS a row of the table (`isRow`), sorted.
 */
export function offRowTemplates(isRow: (template: string) => boolean): string[] {
  const out = new Set<string>();
  for (const p of OLD_HAND_PATTERNS) {
    const base = p.endsWith('/*') ? p.slice(0, -2) : p;
    out.add(`${base}/${UNROUTED}`);
    out.add(`${base}/`);
    if (p.endsWith('/*')) out.add(`${base}/${UNROUTED}/deeper`);
  }
  for (const row of OLD_ROWS) {
    out.add(`${row}/${UNROUTED}`);
    out.add(`${row}/`);
    const segs = row.split('/');
    for (let i = segs.length - 1; i > 0; i--) {
      const seg = segs[i] ?? '';
      if (seg.startsWith(':')) continue;
      out.add(segs.map((s, j) => (j === i ? encodeFirst(s) : s)).join('/'));
      break;
    }
    segs.forEach((seg, i) => {
      if (seg.startsWith(':')) out.add(segs.map((s, j) => (j === i ? '' : s)).join('/'));
    });
  }
  return [...out].filter((t) => !isRow(t)).sort();
}
