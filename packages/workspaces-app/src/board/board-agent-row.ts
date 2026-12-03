/**
 * A member's own connected agent in "Who has access": one row under its
 * person, with Revoke for the owner (`DELETE agent-connections/<personId>`).
 * The row model is `agentRow` in `board-access-rows.ts`; the list that draws
 * it is `board-members.ts`.
 */
import type { Row } from './board-access-rows.ts';

/** What the list lends the row: its toast, its re-read, and its one-write-
 *  at-a-time runner. */
export interface AgentRowHost {
  toast: (message: string) => void;
  refresh: () => Promise<void>;
  run: (work: () => Promise<void>) => void;
}

/**
 * The row's element. `revoke` absent draws no button: a member's view. A
 * Revoke ends the agent, says so in a toast, and re-reads the list.
 */
export function drawAgentRow(
  doc: Document,
  row: Row,
  btnClass: string,
  revoke: ((personId: string) => Promise<boolean>) | undefined,
  host: AgentRowHost,
): HTMLElement {
  const personId = row.revoke;
  const onRevoke =
    revoke && personId !== undefined
      ? () =>
          host.run(async () => {
            host.toast(revokedToast(row.title, await revoke(personId)));
            await host.refresh();
          })
      : null;
  const el = (tag: string, cls: string, text?: string) => {
    const e = doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const out = el('div', 'board-member acc-under byoa-agent-row');
  out.dataset.key = row.key;
  const who = el('span', 'acc-who');
  const name = el('span', 'board-member-who', row.title);
  name.prepend(el('span', 'byoa-dot'));
  who.append(name, el('span', 'acc-via', row.meta));
  out.appendChild(who);
  if (!onRevoke) return out;
  const go = doc.createElement('button');
  go.type = 'button';
  go.className = `${btnClass} board-member-remove`;
  go.textContent = 'Revoke';
  go.setAttribute('aria-label', `Revoke ${row.title}`);
  go.addEventListener('click', onRevoke);
  out.appendChild(go);
  return out;
}

/** What the toast says after a Revoke. */
export function revokedToast(title: string, ok: boolean): string {
  return ok
    ? `${title} is revoked. Its person keeps their own access.`
    : `Could not revoke ${title}.`;
}
