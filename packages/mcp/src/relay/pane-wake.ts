/**
 * A copy of what the channel carries to a project machine's lead, so an event
 * the channel fails to deliver can still wake it.
 *
 * The channel wakes the lead by itself. The relay also keeps the session's
 * channel frames in a file the lead user owns, `$CW_LEAD_ROOT/board-inbox.md`,
 * one block per frame. `lead.sh supervise` looks for each in the session's
 * transcript, and for those that are not there it types one fixed line asking
 * the session to read them from a file (lead.sh, `wake_if_news`). That check
 * reads the blocks back (`parseBatch` in infra/project-machine/lead-wake.ts),
 * so the two change together.
 * The typed line never carries board text: the words a frame holds reach the
 * session only as a file it reads, as they would have reached it as a frame.
 *
 * Which frames: exactly those the session's stream carries as
 * `notifications/claude/channel`, which is the rule the channel already
 * applies. The connector has dropped the self-authored, the bookkeeping and
 * the held before a frame is written (frame-handler.ts, channel-messages.ts).
 * Two notices on that stream are the transport reporting on itself, and
 * neither is news: a replay gap, and the watch restore. Both are skipped
 * here, so a reconnect alone wakes nobody.
 *
 * Only with `CW_LEAD=1` and `CW_LEAD_ROOT`, which only the project machine's
 * entrypoint sets for the lead it launches. A session on a Mac has neither,
 * and its relay writes nothing. The compiled relay (relay.swift) runs only
 * on macOS, so it has no twin of this.
 */
import { type Rpc, isRecord } from './relay-wire.ts';

/** The frames the transport writes about itself (outbox.ts, watch-restore.ts). */
const TRANSPORT_NOTICES = new Set(['replay.gap', 'watches.restored']);

export const INBOX_FILE = 'board-inbox.md';

/** The inbox's path, or null when this session is not a project machine's lead. */
export function paneWakeInbox(env: Record<string, string | undefined>): string | null {
  const root = env.CW_LEAD_ROOT?.trim();
  if (env.CW_LEAD !== '1' || !root) return null;
  return `${root.replace(/\/+$/, '')}/${INBOX_FILE}`;
}

/**
 * The block a frame adds to the inbox, or null for a frame that wakes nobody.
 * The frame's own words, as the channel would have shown them, under a line
 * naming its event and ids.
 */
export function inboxEntry(msg: Rpc): string | null {
  if (msg.method !== 'notifications/claude/channel' || !isRecord(msg.params)) return null;
  const { content, meta, sent_at: sentAt } = msg.params as Record<string, unknown>;
  if (typeof content !== 'string' || content.trim() === '') return null;
  const m = isRecord(meta) ? meta : {};
  const event = typeof m.event === 'string' ? m.event : '';
  if (TRANSPORT_NOTICES.has(event)) return null;
  const ids = Object.entries(m)
    .filter(([, v]) => typeof v === 'string' || typeof v === 'number')
    // One line: a value with a line break in it cannot start a header.
    .map(([k, v]) => `${k}=${String(v).replace(/\s+/g, ' ')}`)
    .join(' ');
  const at = typeof sentAt === 'string' ? sentAt.replace(/\s+/g, ' ') : '';
  // Fenced, with a fence longer than any run of backticks in the words, so
  // a comment cannot close it early or pose as an event of its own.
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `### ${at}${ids ? ` ${ids}` : ''}\n\n${fence}text\n${content}\n${fence}\n\n`;
}

export interface PaneWakeDeps {
  path: string | null;
  /** Append to the file, creating it with mode 600. */
  append: (path: string, text: string) => void;
  log: (line: string) => void;
}

/** Watches the session's stream; returns the function each frame goes through. */
export function createPaneWake(deps: PaneWakeDeps): (msg: unknown) => void {
  if (deps.path === null) return () => {};
  const path = deps.path;
  let failed = false;
  return (msg) => {
    if (!isRecord(msg)) return;
    const entry = inboxEntry(msg);
    if (entry === null) return;
    try {
      deps.append(path, entry);
      failed = false;
    } catch (e) {
      // Said once per run of failures, not once per frame.
      if (!failed) deps.log(`pane-wake: could not write ${path}: ${(e as Error).message}`);
      failed = true;
    }
  };
}
