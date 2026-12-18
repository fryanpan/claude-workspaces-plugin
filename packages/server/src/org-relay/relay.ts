/**
 * The relay: carries agent messages between project servers, applying the
 * organization rule and the filter on the way.
 *
 * A lead never holds another project's token; the relay does, as its own
 * process (and, on the Mac, its own macOS user). A seat sends by opening a
 * thread on its outbox doc, on its own board, whose first line is
 * `to: <seat id>` and whose remaining lines are the message. The relay reads
 * each outbox with that server's credentials, so the SENDER is the seat that
 * owns the outbox the thread was found on and whose agent id opened it,
 * never a name the message carries. A lead posts with its own board-scoped
 * token (`at2`), and the server records the token's agent as the author
 * whatever the body claims, so another agent on the board cannot open a
 * thread on a lead's outbox as that lead. A caller on the server's machine
 * that presents no token is trusted-local and its claimed author stands, so
 * the author id is not enough: the relay also needs the server's record that
 * the seat's own token, for the seat's board, opened the thread (`openerProof`,
 * `thread-opener-proofs.ts`). That token is its `at2`, or, for a seat whose
 * session reaches its own board on that server's loopback (Team Lead on the
 * Mac), the session's own agent token (`at1`), which the server mints only to
 * that agent's process and records against the board the outbox is filed on.
 *
 * A lead may also answer a message where it reads it: a reply on an INBOX
 * thread the relay delivered is a message to the seat that sent the
 * original. That seat comes from the relay's own log, which records the
 * thread each delivery was posted as, never from the thread's words. The
 * reply's sender is proved the way an outbox thread's is, by the server's
 * record that the seat's own token posted that comment (`authorProof`). So
 * the relay's comments, a person's and any other agent's are never sent. A
 * comment under the seat's own agent id with no such proof (edited since, or
 * posted without the token) is refused, and told so, when a second pass still
 * finds none: the server writes the comment before its proof, so one read
 * could fall between the two. A reply is always a plain message: a kind's
 * line in it is quoted like any other, and a `to:` line refuses it. A
 * proved reply on a thread the relay posted but has no logged thread id for
 * (it was delivered before the log kept one) is refused, and told so.
 *
 * Each message ends in exactly one of three verdicts, every one logged
 * without its body (`relay-log.ts`):
 *
 *  - **refused**: unknown seat, empty, too long, or across organizations
 *    from a seat without cross-organization access.
 *  - **held**: it needed the filter (from another organization, or from a
 *    seat marked untrusted) and a fixed check tripped, the classifier
 *    flagged it, the classifier failed or timed out, or there is no
 *    classifier. Held messages wait for Bryan in the hold queue and never
 *    reach the lead until he releases one.
 *  - **delivered**: posted on the recipient's inbox doc as quoted data,
 *    marked with the sender's seat and organization, and addressed to the
 *    recipient seat's agent, so it reaches that agent's stream (or waits on
 *    its comment queue) whether or not it watches the inbox doc. A board
 *    that does not list the agent as attached refuses the address; the
 *    relay then delivers unaddressed, which still reaches the board's lead.
 *
 * The line after `to:` may name a kind (`relay-kinds.ts`): a dispatch of one
 * task, a wake, or a restart request. A restart request is refused unless
 * the recipient seat's `restartFrom` names the sender, and is delivered
 * unaddressed as one fixed line for the project machine's supervisor
 * (`infra/project-machine/lead-restart.ts`) to act on.
 *
 * A delivery that fails in transit gets no verdict and is tried again on the
 * next pass, so a recipient server that is down loses nothing.
 */
import { BOARD_AGENT_TOKEN_TTL_MS } from '../auth/board-agent-token.ts';
import { configuredHostFetch } from '../outbound-fetch.ts';
import { bearerAgentId, createBearerKeeper } from './relay-bearers.ts';
import {
  type RelayFetch,
  type RelayThread,
  type TokenProof,
  deliverToInbox,
  readInbox,
  readOutbox,
  replyToSender,
} from './relay-client.ts';
import type { RelayConfig, RelaySeat } from './relay-config.ts';
import type { RelayFilter } from './relay-filter.ts';
import { type RelayKind, parseRelayKind } from './relay-kinds.ts';
import type { RelayStore, RelayVerdict } from './relay-log.ts';
import { applyOrganizationRule, deliveredText, fixedCheckHit } from './relay-rule.ts';

export interface RelayMessage {
  id: string;
  from: string;
  to: string;
  /** Everything after the `to:` line, the kind's own line included; for a
   *  reply on an inbox thread, the whole comment. */
  text: string;
  /** True for a reply: its first line names no kind, whatever it says. */
  plain?: boolean;
}

export type RelayOutcome =
  | { verdict: Exclude<RelayVerdict, 'released'>; reason?: string }
  | { verdict: 'failed'; reason: string };

export interface RelayOptions {
  config: RelayConfig;
  store: RelayStore;
  /** null: no classifier, so every message that needs one is held. */
  filter: RelayFilter | null;
  fetch?: RelayFetch;
  filterTimeoutMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Where renewed board tokens are kept (`relay-bearers.ts`); null keeps
   *  them in memory. */
  stateDir?: string | null;
}

export interface Relay {
  /** Decide and carry one message whose sender the caller has attested. */
  handle(message: RelayMessage): Promise<RelayOutcome>;
  /** Read every outbox and inbox once and handle each new message. */
  pollOnce(): Promise<void>;
  /** Deliver a held message Bryan released. */
  release(id: string): Promise<'released' | 'not-held' | 'refused' | 'failed'>;
}

const TO_LINE = /^\s*to:\s*([A-Za-z0-9_-]{1,128})\s*$/i;

/** `to: <seat>` then the message, or null when the thread is not one. */
export function parseOutboxText(text: string): { to: string; text: string } | null {
  const nl = text.indexOf('\n');
  const first = nl < 0 ? text : text.slice(0, nl);
  const m = TO_LINE.exec(first);
  if (!m) return null;
  return { to: m[1] as string, text: nl < 0 ? '' : text.slice(nl + 1).trim() };
}

/** The kind a message's first line names; a reply is always a plain message. */
function kindOf(m: { text: string; plain?: boolean }): ReturnType<typeof parseRelayKind> {
  return m.plain ? { kind: { kind: 'message' }, text: m.text } : parseRelayKind(m.text);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('relay filter timed out')), ms);
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

export function createRelay(opts: RelayOptions): Relay {
  const { config, store } = opts;
  const fetchFn: RelayFetch =
    opts.fetch ?? configuredHostFetch(Array.from(config.servers.values(), (s) => s.baseUrl));
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.error(line));
  const filterTimeoutMs = opts.filterTimeoutMs ?? 15_000;
  const handled = store.handledIds();
  /** Ids whose delivery failed in transit and was already logged once. */
  const failedOnce = new Set<string>();
  /** Ids the filter passed whose delivery failed: a retry is not judged again. */
  const passed = new Set<string>();
  /** Seats whose inbox the last pass could not read, each logged once. */
  const unreadInbox = new Set<string>();
  /** Replies under a seat's own agent id that one pass found no proof for. */
  const unproved = new Set<string>();
  let polling = false;
  const bearers = createBearerKeeper({
    fetch: fetchFn,
    config,
    stateDir: opts.stateDir ?? null,
    ttlMs: BOARD_AGENT_TOKEN_TTL_MS,
    now,
    log,
  });

  const record = (
    m: RelayMessage,
    verdict: RelayVerdict,
    from: RelaySeat | undefined,
    to: RelaySeat | undefined,
    { reason, inboxThread }: { reason?: string; inboxThread?: string | null } = {},
  ) => {
    store.append({
      ts: now(),
      id: m.id,
      from: m.from,
      to: m.to,
      fromOrganization: from?.organization ?? null,
      toOrganization: to?.organization ?? null,
      verdict,
      ...(reason ? { reason } : {}),
      ...(inboxThread ? { inboxThread } : {}),
    });
    handled.add(m.id);
  };

  /**
   * Why a filtered message must be held, or null to deliver it. `logged` is
   * what the log may say; `detail` is the classifier's own sentence, which
   * may quote the message and so goes only into the hold queue.
   */
  async function holdReason(
    m: RelayMessage,
    from: RelaySeat,
    to: RelaySeat,
  ): Promise<{ logged: string; detail: string } | null> {
    const hit = fixedCheckHit(m.text);
    if (hit) return { logged: `fixed-check:${hit}`, detail: `fixed-check:${hit}` };
    if (!opts.filter) return { logged: 'no-filter', detail: 'no-filter' };
    try {
      const verdict = await withTimeout(
        opts.filter({
          text: m.text,
          fromSeat: from.id,
          fromOrganization: from.organization,
          toSeat: to.id,
          toOrganization: to.organization,
          senderActsForOwner: from.actsForOwner,
        }),
        filterTimeoutMs,
      );
      return verdict.hold ? { logged: 'filter-flagged', detail: verdict.reason } : null;
    } catch {
      return { logged: 'filter-unavailable', detail: 'filter-unavailable' };
    }
  }

  async function deliver(
    m: RelayMessage,
    from: RelaySeat,
    to: RelaySeat,
    cross: boolean,
    kind: RelayKind,
    text: string,
  ) {
    const server = config.servers.get(to.server);
    if (!server) return null;
    return deliverToInbox(
      fetchFn,
      server,
      to.board,
      to.inboxDoc,
      deliveredText(from, cross, text, kind, to),
      `relay-${m.id}`,
      // A restart is for the machine's supervisor, not the session it ends.
      kind.kind === 'restart' ? undefined : to.agentId,
    );
  }

  async function handle(m: RelayMessage): Promise<RelayOutcome> {
    if (handled.has(m.id)) return { verdict: 'refused', reason: 'duplicate' };
    const parsedKind = kindOf(m);
    if ('refuse' in parsedKind) {
      record(m, 'refused', config.seats.get(m.from), config.seats.get(m.to), {
        reason: parsedKind.refuse,
      });
      return { verdict: 'refused', reason: parsedKind.refuse };
    }
    const { kind, text } = parsedKind;
    const rule = applyOrganizationRule(config, m.from, m.to, text, kind);
    if (rule.kind === 'refuse') {
      record(m, 'refused', config.seats.get(m.from), config.seats.get(m.to), {
        reason: rule.reason,
      });
      return { verdict: 'refused', reason: rule.reason };
    }
    const { from, to, crossOrganization } = rule;
    if (rule.filter && !passed.has(m.id)) {
      const reason = await holdReason(m, from, to);
      if (reason) {
        store.hold({
          ts: now(),
          id: m.id,
          from: m.from,
          to: m.to,
          reason: reason.detail,
          text: m.text,
          ...(m.plain ? { plain: true } : {}),
        });
        record(m, 'held', from, to, { reason: reason.logged });
        return { verdict: 'held', reason: reason.logged };
      }
      passed.add(m.id);
    }
    const landed = await deliver(m, from, to, crossOrganization, kind, text);
    if (!landed) {
      if (!failedOnce.has(m.id)) log(`[relay] delivery of ${m.id} to ${to.id} failed; will retry`);
      failedOnce.add(m.id);
      return { verdict: 'failed', reason: 'delivery-failed' };
    }
    passed.delete(m.id);
    record(m, 'delivered', from, to, { inboxThread: landed.threadId });
    return { verdict: 'delivered' };
  }

  function outcomeText(outcome: RelayOutcome, to: string): string {
    switch (outcome.verdict) {
      case 'delivered':
        return `Relay: delivered to ${to}.`;
      case 'held':
        return `Relay: held for Bryan before delivery to ${to}.`;
      case 'refused':
        return `Relay: refused (${outcome.reason ?? 'refused'}).`;
      default:
        return '';
    }
  }

  async function pollSeat(seat: RelaySeat): Promise<void> {
    const server = config.servers.get(seat.server);
    if (!server) return;
    const outbox = await readOutbox(fetchFn, server, seat.board, seat.outboxDoc);
    // A server that did not answer is not asked again in the same pass.
    if (!outbox) return;
    for (const thread of outbox) await handleThread(seat, thread);
    const inbox = await readInbox(fetchFn, server, seat.board, seat.inboxDoc);
    if (!inbox) {
      if (!unreadInbox.has(seat.id)) log(`[relay] the inbox of ${seat.id} could not be read`);
      unreadInbox.add(seat.id);
      return;
    }
    unreadInbox.delete(seat.id);
    for (const thread of inbox) await handleReplies(seat, thread);
  }

  /** Whether the server recorded the seat's own token as the poster. */
  const isSeatsOwn = (seat: RelaySeat, proof: TokenProof | null | undefined) =>
    proof?.agentId === seat.agentId && proof.boardId === seat.board;

  /** Send each new reply the seat posted on a thread the relay delivered. */
  async function handleReplies(seat: RelaySeat, thread: RelayThread): Promise<void> {
    const server = config.servers.get(seat.server);
    if (!server) return;
    const idOf = (commentId: string) => `${seat.id}:${thread.id}:${commentId}`;
    const fresh = thread.comments.filter(
      (c) => c.id && c.authorId === seat.agentId && !handled.has(idOf(c.id)),
    );
    if (fresh.length === 0) return;
    const sender = store.senderOfInboxThread(seat.id, thread.id);
    // With no logged delivery, only a thread the relay opened is its to
    // answer; another agent's thread on this doc is left alone.
    const relayAgent = bearerAgentId(server.bearers.get(seat.board) ?? '');
    const relayOpened = relayAgent !== null && thread.openerProof?.agentId === relayAgent;
    if (sender === null && !relayOpened) return;
    const tell = (text: string) =>
      replyToSender(fetchFn, server, seat.board, seat.inboxDoc, thread.id, text);

    for (const comment of fresh) {
      const id = idOf(comment.id);
      const message = { id, from: seat.id, to: sender ?? '', text: comment.text, plain: true };
      const refuse = async (reason: string, why: string) => {
        record(message, 'refused', seat, config.seats.get(message.to), { reason });
        await tell(`Relay: not sent. ${why}`);
      };
      if (!isSeatsOwn(seat, comment.authorProof)) {
        // A thread with no logged delivery may hold replies from before
        // proofs were kept, so nothing is said there.
        if (sender === null) continue;
        if (!unproved.has(id)) {
          unproved.add(id);
          continue;
        }
        unproved.delete(id);
        await refuse(
          'no-author-proof',
          'The relay could not verify who posted this. Post it again as a new reply.',
        );
        continue;
      }
      unproved.delete(id);
      if (sender === null) {
        await refuse(
          'no-delivery-record',
          'The relay has no record of who sent this message. Send your reply from your outbox.',
        );
        continue;
      }
      if (parseOutboxText(comment.text)) {
        await refuse(
          'addressed-reply',
          `A reply here goes only to ${sender}, so it cannot start with a "to:" line. To choose who gets it, send it from your outbox.`,
        );
        continue;
      }
      const reply = outcomeText(await handle(message), sender);
      if (reply) await tell(reply);
    }
  }

  async function handleThread(seat: RelaySeat, thread: RelayThread): Promise<void> {
    const id = `${seat.id}:${thread.id}`;
    if (handled.has(id)) return;
    const opener = thread.comments[0];
    // Only the seat's own agent sends from its outbox, and only with its own
    // token (`at2` for the seat's board, or its session's `at1` on the
    // board's server): the server's opener proof, not the author id, which a
    // loopback caller without a token can claim. A thread
    // anybody else opened there is left alone, unlogged; it is not a message.
    if (!opener || thread.createdById !== seat.agentId || opener.authorId !== seat.agentId) return;
    if (!isSeatsOwn(seat, thread.openerProof)) return;
    const parsed = parseOutboxText(opener.text);
    if (!parsed) return;
    const server = config.servers.get(seat.server);
    const outcome = await handle({ id, from: seat.id, to: parsed.to, text: parsed.text });
    const reply = outcomeText(outcome, parsed.to);
    if (reply && server) {
      await replyToSender(fetchFn, server, seat.board, seat.outboxDoc, thread.id, reply);
    }
  }

  return {
    handle,
    async pollOnce() {
      if (polling) return;
      polling = true;
      try {
        await bearers.run();
        for (const seat of config.seats.values()) await pollSeat(seat);
      } finally {
        polling = false;
      }
    },
    async release(id) {
      const held = store.pending().find((h) => h.id === id);
      if (!held) return 'not-held';
      // The rule is asked again: a seat whose access was withdrawn since
      // the hold does not get its message through by a release.
      const parsedKind = kindOf(held);
      if ('refuse' in parsedKind) return 'refused';
      const { kind, text } = parsedKind;
      const rule = applyOrganizationRule(config, held.from, held.to, text, kind);
      if (rule.kind === 'refuse') return 'refused';
      const { from, to } = rule;
      const landed = await deliver(held, from, to, rule.crossOrganization, kind, text);
      if (!landed) return 'failed';
      store.append({
        ts: now(),
        id: held.id,
        from: held.from,
        to: held.to,
        fromOrganization: from.organization,
        toOrganization: to.organization,
        verdict: 'released',
        ...(landed.threadId ? { inboxThread: landed.threadId } : {}),
      });
      return 'released';
    },
  };
}
