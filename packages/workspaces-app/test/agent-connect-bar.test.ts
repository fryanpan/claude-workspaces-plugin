/**
 * Bring your own agent, on the board page: the Connect your agent bar, the
 * reader's menu, and the agent rows in Who has access.
 *
 * The bar is driven alone with injected reads and writes; the live path and
 * the access rows are driven over a booted board with the fake server and its
 * fake event stream. All names are fixtures.
 */
import type { AgentConnection, MyAgentConnection } from '@claude-workspaces/core/agent-connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAgentConnectBar } from '../src/board/agent-connect-bar.ts';
import { accessRows } from '../src/board/board-access-rows.ts';
import { wireMeMenu } from '../src/board/me-menu.ts';
import { FakeEventSource, settle } from './boot-harness.ts';
import { WS, bootTestBoard, click, el, resetBoardServer, server } from './support/board-drive.ts';

const T0 = Date.UTC(2026, 11, 3, 9, 0);
const ALICE: AgentConnection = {
  personId: 'user-alice',
  personName: 'Alice',
  email: 'alice@harborlight.example',
  agentId: 'agent-alice-agent-1a2b3c4d',
  agentName: "Alice's agent",
  connectedAt: T0,
};
const off: MyAgentConnection = { available: true, name: 'Alice', connection: null };
const used: MyAgentConnection = { ...off, connection: ALICE };
const on: MyAgentConnection = { ...off, connection: { ...ALICE, provenAt: T0 + 1000 } };

function harness(first: MyAgentConnection | null) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let answer = first;
  const sent: Array<{ path: string; method: string }> = [];
  const toasts: string[] = [];
  const copied: string[] = [];
  let reply: { ok: boolean; status: number; data: Record<string, unknown> | null } = {
    ok: true,
    status: 201,
    data: {
      url: `https://board.example/workspaces/${WS}/connect/cc1_x`,
      expiresAt: T0 + 15 * 60_000,
      madeFor: 'Alice',
    },
  };
  const bar = mountAgentConnectBar({
    host,
    workspaceId: WS,
    fetchJson: async <T>() => answer as T | null,
    send: async (path, method) => {
      sent.push({ path, method });
      return reply;
    },
    toast: (m) => toasts.push(m),
    copy: async (t) => {
      copied.push(t);
    },
    now: () => T0,
  });
  return {
    host,
    bar,
    sent,
    toasts,
    copied,
    set: (next: MyAgentConnection | null) => {
      answer = next;
    },
    reply: (next: typeof reply) => {
      reply = next;
    },
    go: () => host.querySelector('.byoa-go') as HTMLButtonElement,
    pop: () => host.querySelector('.byoa-pop'),
  };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the Connect your agent bar', () => {
  it('shows nothing to a reader who cannot connect an agent here', async () => {
    const h = harness({ available: false, name: null, connection: null });
    await vi.waitFor(() => expect(h.bar.state()).not.toBeNull());
    expect(h.host.hidden).toBe(true);
    expect(h.host.textContent).toBe('');
  });

  it('makes a one-time link the member copies with the request in front of it, for 15 minutes', async () => {
    const h = harness(off);
    await vi.waitFor(() => expect(h.host.hidden).toBe(false));
    expect(h.host.dataset.state).toBe('off');
    h.go().click();
    await vi.waitFor(() => expect(h.host.querySelector('.byoa-link')).not.toBeNull());
    expect(h.sent).toEqual([{ path: `/workspaces/${WS}/me/agent-connect`, method: 'POST' }]);
    expect(h.pop()?.textContent).toContain('Paste this into Claude Code');
    expect(h.pop()?.textContent).toContain('Made for Alice. Works for 15 minutes, until');
    expect(h.pop()?.textContent).toContain('for one connection');
    (h.host.querySelector('.byoa-copy') as HTMLButtonElement).click();
    await vi.waitFor(() =>
      expect(h.copied).toEqual([
        `Connect to my board as my agent. Open this link and follow the steps on it: https://board.example/workspaces/${WS}/connect/cc1_x`,
      ]),
    );
    // What the reader sees is what they paste.
    expect(h.host.querySelector('.byoa-link')?.textContent).toBe(h.copied[0]);
    expect(h.host.querySelector('.byoa-copy')?.textContent).toBe('Copied');
  });

  it('says what to do when the link cannot be made', async () => {
    const h = harness(off);
    await vi.waitFor(() => expect(h.host.hidden).toBe(false));
    h.reply({
      ok: false,
      status: 403,
      data: { error: 'not_a_member', message: 'Ask the board’s owner to add you.' },
    });
    h.go().click();
    await vi.waitFor(() =>
      expect(h.host.querySelector('.byoa-problem')?.textContent).toBe(
        'Ask the board’s owner to add you.',
      ),
    );
  });

  it('turns to "<name>’s agent connected" only once the agent has read the task list', async () => {
    const h = harness(off);
    await vi.waitFor(() => expect(h.host.hidden).toBe(false));
    h.go().click();
    await vi.waitFor(() => expect(h.host.querySelector('.byoa-link')).not.toBeNull());
    h.set(used);
    await h.bar.refresh();
    expect(h.host.dataset.state).toBe('off');
    expect(h.pop()?.textContent).toContain('It is reading the board’s task list');
    h.set(on);
    await h.bar.refresh();
    expect(h.host.dataset.state).toBe('on');
    expect(h.pop()).toBeNull();
    expect(h.host.querySelector('.byoa-on')?.textContent).toBe("Alice's agent connected");
    expect(h.toasts.at(-1)).toContain("Alice's agent connected");
    // Both states' words stay in the bar, so it keeps one size.
    expect(h.host.querySelector('.byoa-off')?.textContent).toContain('Bring your own Claude agent');
  });

  it('disconnects after a confirm', async () => {
    const h = harness(on);
    await vi.waitFor(() => expect(h.host.dataset.state).toBe('on'));
    h.go().click();
    expect(h.pop()?.textContent).toContain("Disconnect Alice's agent?");
    h.set(off);
    (h.host.querySelector('.byoa-disconnect') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(h.host.dataset.state).toBe('off'));
    expect(h.sent).toEqual([{ path: `/workspaces/${WS}/me/agent-connect`, method: 'DELETE' }]);
    expect(h.toasts.at(-1)).toBe(
      "Alice's agent is disconnected. It can no longer reach this board.",
    );
  });
});

describe('the reader’s menu', () => {
  it('names the connected agent and disconnects it after a confirm', async () => {
    const button = document.createElement('button');
    const menu = document.createElement('div');
    menu.className = 'hidden';
    document.body.append(button, menu);
    const disconnect = vi.fn(async () => true);
    wireMeMenu({
      button,
      menu,
      localName: 'Alice',
      fetchSession: async () => ({ authenticated: true, user: { name: 'Alice' } }),
      signinHref: '/signin',
      onSignedOut: () => {},
      onRenamed: () => {},
      agent: { state: () => on, disconnect },
    });
    button.click();
    await vi.waitFor(() => expect(menu.textContent).toContain("Alice's agent is connected"));
    (menu.querySelector('.board-me-agent-disconnect') as HTMLButtonElement).click();
    expect(menu.textContent).toContain("Disconnect Alice's agent?");
    (menu.querySelector('.board-me-agent-go') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledTimes(1));
  });
});

describe('the reader’s menu, before the agent has read the board', () => {
  it('still offers Disconnect, for a link somebody else redeemed', async () => {
    const button = document.createElement('button');
    const menu = document.createElement('div');
    menu.className = 'hidden';
    document.body.append(button, menu);
    const disconnect = vi.fn(async () => true);
    wireMeMenu({
      button,
      menu,
      localName: 'Alice',
      fetchSession: async () => ({ authenticated: true, user: { name: 'Alice' } }),
      signinHref: '/signin',
      onSignedOut: () => {},
      onRenamed: () => {},
      agent: { state: () => used, disconnect },
    });
    button.click();
    await vi.waitFor(() => expect(menu.textContent).toContain('has not read the board yet'));
    expect(menu.textContent).not.toContain('No agent connected');
    (menu.querySelector('.board-me-agent-disconnect') as HTMLButtonElement).click();
    (menu.querySelector('.board-me-agent-go') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledTimes(1));
  });
});

describe('Who has access', () => {
  it('lists a member’s agent under that member', () => {
    const rows = accessRows({
      you: { email: null, role: 'owner' },
      members: [
        { email: 'bob@harborlight.example', role: 'member' },
        { email: ALICE.email ?? '', role: 'member' },
      ],
      agents: [{ ...ALICE, provenAt: T0 }],
    });
    expect(rows.map((r) => r.key)).toEqual([
      'bob@harborlight.example',
      'alice@harborlight.example',
      'agent:user-alice',
    ]);
    expect(rows[2]).toMatchObject({ under: true, revoke: 'user-alice', title: "Alice's agent" });
    expect(rows[2]?.meta).toContain('works as Alice can');
  });
});

describe('on an open board', () => {
  const MINE = `/workspaces/${WS}/me/agent-connect`;
  const boardFeed = () => {
    const feed = [...FakeEventSource.opened]
      .reverse()
      .find((es) => es.url.endsWith(`/workspaces/${WS}/events:stream`));
    if (!feed) throw new Error('the board never opened its feed');
    return feed;
  };

  beforeEach(() => {
    resetBoardServer();
    server.on(MINE, off);
    server.on(`/workspaces/${WS}/agent-connections`, { connections: [] });
  });

  it('a connection made elsewhere turns the bar on without a reload', async () => {
    await bootTestBoard();
    await settle();
    expect(el('board-agent-connect').hidden).toBe(false);
    expect(el('board-agent-connect').dataset.state).toBe('off');
    server.on(MINE, on);
    boardFeed().dispatchEvent(new Event('agent-connect.changed'));
    await vi.waitFor(() => expect(el('board-agent-connect').dataset.state).toBe('on'));
    server.on(MINE, off);
    boardFeed().dispatchEvent(new Event('agent-connect.changed'));
    await vi.waitFor(() => expect(el('board-agent-connect').dataset.state).toBe('off'));
  });

  it('the owner revokes a member’s agent from its row, and the row goes live', async () => {
    server.on(`/workspaces/${WS}/members`, {
      you: { email: null, role: 'owner' },
      members: [{ email: ALICE.email, role: 'member' }],
    });
    server.on(`/workspaces/${WS}/agent-connections`, { connections: [{ ...ALICE, provenAt: T0 }] });
    await bootTestBoard();
    await click(el('board-settings'));
    await settle();
    const revoke = el('board-members-list').querySelector('[aria-label="Revoke Alice\'s agent"]');
    expect(revoke).not.toBeNull();
    server.on(`/workspaces/${WS}/agent-connections`, { connections: [] });
    await click(revoke as HTMLElement);
    await settle();
    expect(
      server.calls.some(
        (c) =>
          c.method === 'DELETE' && c.url.endsWith(`/workspaces/${WS}/agent-connections/user-alice`),
      ),
    ).toBe(true);
    expect(el('board-members-list').textContent).not.toContain("Alice's agent");
    // Connected again elsewhere: the open list shows it without a reload.
    server.on(`/workspaces/${WS}/agent-connections`, { connections: [{ ...ALICE, provenAt: T0 }] });
    boardFeed().dispatchEvent(new Event('agent-connect.changed'));
    await vi.waitFor(() => expect(el('board-members-list').textContent).toContain("Alice's agent"));
  });

  it('a member sees their agent listed with no Revoke', async () => {
    server.on(`/workspaces/${WS}/members`, {
      you: { email: ALICE.email, role: 'member', accessRole: 'edit' },
      members: [{ email: ALICE.email, role: 'member', accessRole: 'edit' }],
    });
    server.on(`/workspaces/${WS}/agent-connections`, { connections: [{ ...ALICE, provenAt: T0 }] });
    await bootTestBoard();
    await click(el('board-settings'));
    await settle();
    expect(el('board-members-list').textContent).toContain("Alice's agent");
    expect(el('board-members-list').querySelector('[aria-label^="Revoke"]')).toBeNull();
  });
});
