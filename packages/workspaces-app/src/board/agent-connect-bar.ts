import { escapeHtml } from '@claude-workspaces/core';
/**
 * "Connect your agent": the quiet bar under the board's header that lets a
 * signed-in member connect their own Claude Code agent to this board.
 *
 * Off: "Bring your own Claude agent to this board." and a Connect your agent
 * button. The button makes a one-time link (`POST me/agent-connect`) and a
 * popover shows it, after one sentence asking the agent to follow it, with
 * Copy. The member pastes both into Claude Code; the agent does the rest (`packages/server/src/agent-connect/`).
 *
 * On: "<name>'s agent connected" and Disconnect, in the same bar at the same
 * size. Both labels are stacked in one grid cell and only one is visible, so
 * the bar and its button keep the width of the wider state and nothing beside
 * them moves. The state turns on when the agent has read the board's task
 * list, which the server reports as `provenAt`.
 *
 * Live: the server sends `agent-connect.changed` on the board stream when a
 * connection is made, proven or ended anywhere, and `refresh()` reads again.
 * Shown only when the server says the reader can connect an agent here
 * (`available`): a signed-in member who is not the owner.
 */
import {
  type AgentConnectLink,
  type MyAgentConnection,
  connectAsk,
} from '@claude-workspaces/core/agent-connect';

export interface AgentConnectBarDeps {
  /** The empty element the bar is drawn into. */
  host: HTMLElement;
  workspaceId: string;
  /** A JSON read; null on any failure. */
  fetchJson: <T>(path: string) => Promise<T | null>;
  send: (
    path: string,
    method: string,
    body: unknown,
  ) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }>;
  toast: (message: string) => void;
  copy?: (text: string) => Promise<void>;
  now?: () => number;
}

export interface AgentConnectBar {
  /** Read the reader's connection again and repaint. */
  refresh(): Promise<void>;
  /** The last answer read; null before the first. */
  state(): MyAgentConnection | null;
  /** End the reader's connection. Resolves false when the server refused. */
  disconnect(): Promise<boolean>;
  destroy(): void;
}

/** "09:15", the reader's own clock. */
function clockOf(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function connectedLine(me: MyAgentConnection | null): boolean {
  return me?.connection?.provenAt !== undefined;
}

export function mountAgentConnectBar(deps: AgentConnectBarDeps): AgentConnectBar {
  const { host, workspaceId } = deps;
  const now = deps.now ?? (() => Date.now());
  const copy = deps.copy ?? ((text: string) => navigator.clipboard.writeText(text));
  const base = `/workspaces/${encodeURIComponent(workspaceId)}`;
  let me: MyAgentConnection | null = null;
  let link: AgentConnectLink | null = null;
  let pop: 'none' | 'link' | 'confirm' = 'none';
  let problem = '';
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;

  const agentName = () => `${me?.name ?? 'Your'}'s agent`;

  // Not `.signin-bar`: the write gate takes any element of that class as its
  // own notice already shown, and would then never tell a signed-out reader.
  host.className = 'byoa-bar';
  host.setAttribute('role', 'region');
  host.setAttribute('aria-label', 'Your agent');
  host.hidden = true;

  function popHtml(): string {
    if (pop === 'confirm') {
      return `<div class="byoa-pop" role="dialog" aria-label="Disconnect">
        <h2>Disconnect ${escapeHtml(agentName())}?</h2>
        <p class="byoa-meta">It stops working on this board at once. You can connect it again any time.</p>
        <div class="byoa-acts"><button type="button" class="board-btn byoa-cancel">Cancel</button><button type="button" class="board-btn board-btn-primary byoa-disconnect">Disconnect</button></div>
      </div>`;
    }
    if (pop !== 'link') return '';
    if (problem) {
      return `<div class="byoa-pop" role="dialog" aria-label="Connect your agent"><p class="byoa-problem" role="alert">${escapeHtml(problem)}</p></div>`;
    }
    if (!link) {
      return `<div class="byoa-pop" role="dialog" aria-label="Connect your agent"><p class="byoa-meta">Making your link…</p></div>`;
    }
    const expired = now() >= link.expiresAt;
    const used = me?.connection && !me.connection.provenAt;
    const meta = expired
      ? 'This link expired. Press Connect your agent for a new one.'
      : used
        ? 'Your agent used the link. It is reading the board’s task list.'
        : `Made for ${escapeHtml(link.madeFor)}. Works for 15 minutes, until ${clockOf(link.expiresAt)}, for one connection.`;
    return `<div class="byoa-pop" role="dialog" aria-label="Connect your agent">
      <h2>Paste this into Claude Code</h2>
      <div class="byoa-cmd"><code class="byoa-link">${escapeHtml(connectAsk(link.url))}</code><button type="button" class="byoa-copy"${expired ? ' disabled' : ''}>Copy</button></div>
      <p class="byoa-meta">${meta}</p>
    </div>`;
  }

  function paint(): void {
    if (!me?.available) {
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    const on = connectedLine(me);
    host.hidden = false;
    host.dataset.state = on ? 'on' : 'off';
    host.innerHTML = `
      <span class="byoa-stack"><span class="byoa-off">Bring your own Claude agent to this board.</span><span class="byoa-on"><span class="byoa-dot" aria-hidden="true"></span>${escapeHtml(agentName())} connected</span></span>
      <span class="byoa-anchor"><button type="button" class="byoa-go" aria-haspopup="dialog" aria-expanded="${pop !== 'none'}"><span class="byoa-stack"><span class="byoa-off">Connect your agent</span><span class="byoa-on">Disconnect</span></span></button>${popHtml()}</span>`;
  }

  async function read(): Promise<void> {
    const next = await deps.fetchJson<MyAgentConnection>(`${base}/me/agent-connect`);
    const was = connectedLine(me);
    me = next && typeof next.available === 'boolean' ? next : me;
    const isOn = connectedLine(me);
    if (!was && isOn) {
      if (pop === 'link') pop = 'none';
      link = null;
      if (me) deps.toast(`${agentName()} connected. It read the board’s task list.`);
    }
    if (was && !isOn && pop === 'confirm') pop = 'none';
  }

  async function makeLink(): Promise<void> {
    problem = '';
    link = null;
    pop = 'link';
    paint();
    const res = await deps.send(`${base}/me/agent-connect`, 'POST', {});
    if (!res.ok || typeof res.data?.url !== 'string') {
      const said = typeof res.data?.message === 'string' ? res.data.message : '';
      problem =
        said || 'Could not make a link. Check your connection and press Connect your agent again.';
    } else {
      link = res.data as unknown as AgentConnectLink;
      if (expiryTimer) clearTimeout(expiryTimer);
      expiryTimer = setTimeout(paint, Math.max(0, link.expiresAt - now()) + 50);
    }
    paint();
  }

  async function disconnect(): Promise<boolean> {
    const res = await deps.send(`${base}/me/agent-connect`, 'DELETE', null);
    pop = 'none';
    if (!res.ok) {
      deps.toast('Could not disconnect your agent. Try again.');
      paint();
      return false;
    }
    const name = agentName();
    await read();
    paint();
    deps.toast(`${name} is disconnected. It can no longer reach this board.`);
    return true;
  }

  const onClick = (ev: Event) => {
    const t = ev.target as HTMLElement;
    if (t.closest('.byoa-go')) {
      if (pop !== 'none') {
        pop = 'none';
        paint();
      } else if (connectedLine(me)) {
        pop = 'confirm';
        paint();
      } else void makeLink();
    } else if (t.closest('.byoa-copy') && link) {
      const btn = t.closest('.byoa-copy') as HTMLButtonElement;
      void copy(connectAsk(link.url)).then(
        () => {
          btn.textContent = 'Copied';
          btn.classList.add('done');
        },
        () => deps.toast('Could not copy. Select the text and copy it.'),
      );
    } else if (t.closest('.byoa-cancel')) {
      pop = 'none';
      paint();
    } else if (t.closest('.byoa-disconnect')) void disconnect();
  };
  const onDocClick = (ev: Event) => {
    if (pop === 'none' || host.contains(ev.target as Node)) return;
    pop = 'none';
    paint();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && pop !== 'none') {
      pop = 'none';
      paint();
    }
  };
  host.addEventListener('click', onClick);
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onKey);

  const refresh = async () => {
    await read();
    paint();
  };
  void refresh();

  return {
    refresh,
    state: () => me,
    disconnect,
    destroy() {
      host.removeEventListener('click', onClick);
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onKey);
      if (expiryTimer) clearTimeout(expiryTimer);
    },
  };
}
