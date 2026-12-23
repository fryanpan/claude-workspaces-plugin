#!/usr/bin/env bun
/**
 * Measuring only, never merged. Copied into packages/workspaces-app/test/ of
 * one checkout, it starts that checkout's server on that checkout's client,
 * opens each page in headless Chrome at two widths, and writes the computed
 * colors of every element (open shadow roots and ::before/::after included)
 * and of every rule in every stylesheet, matched or not.
 */
import { type ChildProcess, execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import {
  Cdp,
  launchChrome,
  pageSocketUrl,
  sleep,
  stopBrowser,
  withTimeout,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { prose } from '@claude-workspaces/core';
import { renderAppWaiting } from '../../server/src/app-waiting-page.ts';
import { generateAnswerKeys } from '../../server/src/auth/home-answer-signature.ts';
import { type FetchLike, parseHomeRemotesConfig } from '../../server/src/home-remotes.ts';
import { LeadChatLog } from '../../server/src/lead-chat/log.ts';
import { renderMemberHome, renderNotAMember } from '../../server/src/member-home.ts';
import { renderMockHost } from '../../server/src/mockup-frame.ts';
import { renderSharingOffPage } from '../../server/src/routes/sharing-off-page.ts';
import { widgetAuthPage } from '../../server/src/widget-auth-page.ts';
import { InboxBodies } from '../../server/src/inbox/bodies.ts';
import { InboxStore } from '../../server/src/inbox/store.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { signedInPerson } from '../../server/test/signed-in-person.ts';
import { press } from './inbox-front-page.ts';
import { BARS, LINE, WATERFALL } from './fixtures/mdx-charts.ts';
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';

const OUT = process.env.OUT ?? '';
const SHOTS = process.env.SHOTS;
const CONTROL = process.env.CONTROL === '1';
/** The page also carries a design's own plain names: nothing may move. */
const OWN = process.env.OWN === '1';
function ownNames(): string {
  const css = ['styles.css', 'tokens.css']
    .map((f) => readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8'))
    .join('\n');
  const names = new Set([...css.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1] ?? ''));
  return [...names]
    .filter((n) => n.startsWith('--cw-') && !names.has(n.replace('--cw-', '--')))
    .map((n) => `${n.replace('--cw-', '--')}:${n === '--cw-shade-strength' ? '3' : 'rgb(9,9,9)'}`)
    .join(';');
}
const OWNER_EMAIL = 'owner@harborlight.test';
const LEAD = { agentId: 'harborlight-lead', agentName: 'Harborlight Lead' };
const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known' as const };
const AGENT = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' as const };

const step = (s: string) => process.stderr.write(`[colors] ${s}\n`);
async function until<T>(what: string, read: () => Promise<T | null> | T | null, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`never happened: ${what}`);
}

const READ = `(() => {
  const PROPS = ['color','background-color','background-image','border-top-color','border-right-color',
    'border-bottom-color','border-left-color','outline-color','text-decoration-color','caret-color',
    'column-rule-color','fill','stroke','stop-color','box-shadow','text-shadow','filter','accent-color',
    '-webkit-text-fill-color','scrollbar-color'];
  const norm = (s) => s.split(location.origin).join('');
  const values = []; const at = new Map();
  const intern = (s) => { let i = at.get(s); if (i === undefined) { i = values.length; values.push(s); at.set(s, i); } return i; };
  const colors = (el, pseudo) => { const c = getComputedStyle(el, pseudo); return intern(PROPS.map((p) => p + ': ' + norm(c.getPropertyValue(p))).join('; ')); };
  const els = {}; const roots = [];
  const walk = (root, path) => {
    roots.push([path, root]);
    const go = (el, p) => {
      for (const a of el.getAnimations ? el.getAnimations({ subtree: false }) : []) { try { a.finish(); } catch { a.cancel(); } }
      const cls = (el.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean).sort().join('.');
      const key = p + '>' + el.localName + (cls ? '.' + cls : '') + '[' + [...el.parentNode.children].filter((s) => s.localName === el.localName && (s.getAttribute('class') || '') === (el.getAttribute('class') || '')).indexOf(el) + ']';
      els[key] = colors(el, null);
      for (const ps of ['::before', '::after']) {
        if (getComputedStyle(el, ps).content !== 'none') els[key + ps] = colors(el, ps);
      }
      if (el.shadowRoot) walk(el.shadowRoot, key + '//');
      for (const c of el.children) go(c, key);
    };
    for (const c of root.children) go(c, path);
  };
  walk(document, '');
  // Every rule, whether or not anything on the page matches it: hover, error
  // and empty states included. Its declarations go on a fresh element.
  const rules = {}; let sheets = 0;
  for (const [path, root] of roots) {
    const host = root === document ? document.body : root;
    const probes = [];
    const seen = {};
    const add = (list, media) => {
      for (const r of list) {
        if (r.style && r.selectorText) {
          const text = r.style.cssText;
          if (text) {
            const p = document.createElement('i');
            p.style.cssText = text;
            for (const n of ['transition', 'animation']) p.style.setProperty(n, 'none', 'important');
            const base = path + ' ' + media + ' ' + r.selectorText;
            seen[base] = (seen[base] || 0) + 1;
            probes.push([base + ' #' + seen[base], p]);
          }
          if (r.cssRules && r.cssRules.length) add(r.cssRules, media + ' ' + r.selectorText);
        } else if (r.cssRules) add(r.cssRules, media + '@' + (r.conditionText || r.name || r.constructor.name));
      }
    };
    for (const s of [...root.styleSheets, ...(root.adoptedStyleSheets || [])]) {
      if (s.disabled || (s.media.mediaText && !matchMedia(s.media.mediaText).matches)) continue;
      let list; try { list = s.cssRules; } catch { continue; }
      sheets++;
      add(list, '');
    }
    const box = document.createElement('div');
    for (const [, p] of probes) box.append(p);
    host.append(box);
    for (const [k, p] of probes) rules[k] = colors(p, null);
    box.remove();
  }
  return { values, els, rules, sheets };
})()`;

/** Home on a second server: asks under goals, and another server's board. */
async function goalsHome(dir: string, appDist: string, widgetDist: string) {
  const dataDir = join(dir, 'data2');
  mkdirSync(dataDir, { recursive: true });
  const MASTER = { id: 'agent-harbour-master', name: 'Harbour Master', kind: 'agent' };
  const BOARD = 'w-riverbend';
  const [mac, cloud] = ['mac-origin.harborlight.test', 'riverbend-origin.harborlight.test'];
  const boot = (extra: Parameters<typeof createServer>[0] = {}) =>
    createServer({
      port: 0,
      dataDir,
      ownerEmail: OWNER_EMAIL,
      spawnerAgentId: null,
      identifyAgentCaller: async () => ({ ok: true, agentId: MASTER.id, via: 'session' }),
      keepMovingCadenceMs: 0,
      markdownAppDistDir: appDist,
      widgetDistDir: widgetDist,
      ...extra,
    });
  const send = async (h: ServerHandle, method: string, path: string, body: unknown, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${h.port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  };
  const first = boot();
  const plan = first.tasks.createWorkspace('Saltmarsh plan').id;
  await send(first, 'PUT', `/workspaces/${plan}/lead`, { leadAgentId: MASTER.id, author: MASTER });
  await first.stop();
  writeFileSync(join(dataDir, 'review-plan.json'), JSON.stringify({ planWorkspaceId: plan }));
  const keyFile = join(dir, 'answers.pem');
  writeFileSync(keyFile, generateAnswerKeys().privateKey, { mode: 0o600 });
  const config = parseHomeRemotesConfig(
    JSON.stringify({
      address: 'https://workspaces.harborlight.test',
      self: mac,
      boardOrigins: { [mac as string]: [plan], [cloud as string]: [BOARD] },
      serviceTokens: { [cloud as string]: { clientId: 'test.access', clientSecret: 'test-secret' } },
      addresses: { [cloud as string]: 'https://riverbend.harborlight.test' },
      answerKeys: { [cloud as string]: keyFile },
    }),
  );
  if ('error' in config) throw new Error(config.error);
  const rows = [1, 2, 3].map((n) => ({
    key: `${BOARD}:task-review:t-${n}:r-${n}`,
    kind: 'task-review',
    title: `Riverbend t-${n}`,
    ask: `Ship part ${n} on Friday?`,
    askedBy: 'Riverbend lead',
    since: Date.UTC(2026, 10, 1),
    href: `/workspaces/${BOARD}?task=t-${n}`,
    content: {
      shape: 'decision',
      detail: 'Friday reaches more readers.',
      options: [
        { id: 'fri', label: 'Friday' },
        { id: 'mon', label: 'Monday', detail: 'After the freeze' },
      ],
      answerable: true,
    },
  }));
  const remote: FetchLike = async (input) =>
    new URL(input).pathname.endsWith('/events:stream')
      ? new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          headers: { 'content-type': 'text/event-stream' },
        })
      : Response.json({ v: 1, boardId: BOARD, boardName: 'Riverbend', rows });
  const h = boot({ homeRemotes: { config, fetch: remote, retryMs: 50 } });
  const base = `http://127.0.0.1:${h.port}`;
  const html = async () => (await fetch(`${base}/`)).text();
  await until('the remote rows', async () => ((await html()).includes('t-3:r-3') ? true : null));
  const { token } = (await (await fetch(`${base}/api/agents/${MASTER.id}/token`)).json()) as {
    token: string;
  };
  for (const [n, goal] of [[1, 'urgent'], [2, 'not-this-week']] as const) {
    await send(
      h,
      'POST',
      '/api/review-queue/rank',
      { agentId: MASTER.id, key: rows[n - 1]?.key, rank: n, goal },
      { authorization: `Bearer ${token}` },
    );
  }
  return {
    base,
    stop: () => h.stop(),
    cookie: signedInPerson(h, dataDir, base, { email: OWNER_EMAIL }).headers.cookie ?? '',
  };
}

/** Pages a member, a visitor or an outage gets, drawn by their own renderers
 *  and served as they answer, `/app/*` coming from the real server. */
function standalone(base: string, html: string) {
  const now = Date.now();
  const row = (id: string, name: string, retired: boolean) => ({
    id,
    name,
    role: (retired ? 'editor' : 'owner') as 'owner',
    lastActivityAt: now - 60_000,
    retired,
  });
  const ago = (min: number, extra: object = {}) =>
    renderAppWaiting({
      app: 'Harborlight',
      boardHref: '/workspaces/w-1',
      askUrl: '/ask',
      askedName: 'Harborlight Lead',
      now,
      outage: { since: now - min * 60_000, askedAt: now - min * 60_000, to: 'a', addressedAs: 'attacher', ...extra },
    });
  const pages: Record<string, () => string> = {
    '/member': () => renderMemberHome('alice@harborlight.test', [row('w-1', 'Harborlight', false), row('w-2', 'Riverbend', true)], now),
    '/member-none': () => renderMemberHome('alice@harborlight.test', [], now),
    '/not-a-member': () => renderNotAMember('alice@harborlight.test', '/'),
    '/sharing-off': () =>
      renderSharingOffPage({ enabled: false, card: { path: '/x', change: {}, headline: 'Sharing was turned off', detail: 'It was off at noon.' } }).html,
    '/widget-auth': () => widgetAuthPage(),
    '/waiting': () => ago(0),
    '/waiting-stuck': () => ago(9),
    '/visitor-mock': () =>
      renderMockHost({ workspaceId: 'w-1', docId: 'mock', html, workspaceName: 'Harborlight', url: new URL('http://127.0.0.1/workspaces/w-1/mockups/mock'), items: [], visitor: true }),
  };
  const s = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const u = new URL(req.url);
      const page = req.method === 'GET' ? pages[u.pathname] : undefined;
      if (page) return new Response(page(), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (u.pathname.startsWith('/app/')) return fetch(`${base}${u.pathname}${u.search}`);
      return new Response('', { status: 503, headers: { 'x-cw-app-down': '1' } });
    },
  });
  return { base: `http://127.0.0.1:${s.port}`, stop: () => s.stop(true), paths: Object.keys(pages) };
}

/** One name per surface, so a page where the reader sees nothing says so. */
const CONTROLS = ['--home-fg', '--home-inbox-line', '--cw-accent-fill-hover', '--cw-bg-control-hover', '--cw-diff-add-bg',
  '--cw-chat-agent-bg', '--cw-signin-fill-hover', '--cw-danger-fg', '--cw-coach-bg', '--cw-banner-bg', '--cw-banner-joined-bg',
  '--cw-dock-fg-muted', '--cw-series-1', '--cw-bar-bg', '--cw-nav-bg', '--cw-pill-bg', '--page-fg', '--cw-code-bg', '--cw-on-fill'];

const browsers: Array<{ proc: ChildProcess; profile: string }> = [];

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'colors-'));
  const widgetDist = join(dir, 'widget');
  await buildWidget(widgetDist);
  const appDist = join(dir, 'app');
  const built = spawnSync(
    'bun',
    ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
    { encoding: 'utf8', timeout: 120_000 },
  );
  if (built.status !== 0) throw new Error(`build failed:\n${built.stderr}`);
  const dataDir = join(dir, 'data');
  mkdirSync(join(dataDir, 'inbox'), { recursive: true });
  writeFileSync(
    join(dataDir, 'inbox', 'config.json'),
    JSON.stringify({
      readerAgentId: 'agent-reader',
      slack: [{ workspace: 'harbor', label: 'Harbor', host: 'harborlight' }],
    }),
  );
  const inbox = new InboxStore(dataDir);
  const at = Date.now();
  const posted = inbox.post(
    ['Wants a yes on the Saltmarsh dates', 'Asks whether Riverbend can move', 'Sends the survey', 'Asks for the timetable', 'Wants the dock lit', 'Asks about noon'].map(
      (purpose, i) => ({
        dedupeKey: `gmail:c${i}`,
        source: 'gmail' as const,
        workspace: 'email',
        senderLabel: i % 2 ? 'Bob (Saltmarsh)' : 'Alice (Riverbend)',
        senderKey: `a1b2c3d4e5f6071${i}`,
        senderKnown: i !== 2,
        purpose,
        askKind: (i % 2 ? 'reply' : 'decision') as 'decision',
        replyBy: 'tomorrow' as const,
        goal: null,
        link: null,
        receivedAt: at - (i + 1) * 25 * 60_000,
        messageCount: i + 1,
        lastFromOwner: false,
      }),
    ),
    'pass-c',
  );
  if (!posted.ok) throw new Error('inbox refused');
  new InboxBodies(dataDir).putAll(posted.ids.map((id, i) => [id, `Message ${i} text.`]));
  const handle: ServerHandle = createServer({
    port: 0,
    dataDir,
    widgetDistDir: widgetDist,
    markdownAppDistDir: appDist,
    requireSignInToWrite: false,
    ownerEmail: OWNER_EMAIL,
    emailCodeSignIn: true,
    spawnerAgentId: null,
    inboxTransport: { ready: () => false, send: async () => ({ ok: false, error: 'unused' }) },
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return (await r.json()) as Record<string, unknown>;
  };

  step('data');
  const ws = handle.tasks.createWorkspace('Harborlight').id;
  handle.tasks.createWorkspace('Riverbend');
  handle.tasks.attachAgent(ws, { ...LEAD, runtime: 'claude-code-local' });
  handle.tasks.setLeadAgent(ws, LEAD.agentId, { actor: ALICE });
  const tasks: string[] = [];
  for (const title of ['Moor the ferry', 'Paint the slipway', 'Print the timetable', 'Light the dock']) {
    const made = handle.tasks.createTask(ws, {
      title,
      body: `Alice can ${title.toLowerCase()} so that the boats run.\n\n- one\n- \`two\`\n\n> three\n\n| a | b |\n|---|---|\n| 1 | 2 |`,
      actor: ALICE,
    });
    if (!made.ok) throw new Error('task refused');
    tasks.push(made.task.id);
  }
  const T0 = tasks[0] as string;
  handle.tasks.addReviewItem(
    T0,
    {
      shape: 'decision',
      headline: 'Ship the Saltmarsh notes today?',
      detail: 'They are drafted and reviewed.',
      options: [
        { id: 'yes', label: 'Ship today' },
        { id: 'no', label: 'Hold for Monday' },
      ],
    },
    { actor: { id: LEAD.agentId, name: LEAD.agentName, kind: 'agent' } },
  );
  const log = new LeadChatLog(dataDir);
  for (let i = 0; i < 8; i++) {
    log.append(ws, {
      id: `m${i}`,
      role: i % 2 ? 'agent' : 'person',
      author: i % 2 ? { id: LEAD.agentId, name: LEAD.agentName } : ALICE,
      text: `Message ${i} about the dock with \`code\` and a [link](https://example.com).\n\n| a | b |\n|---|---|\n| 1 | 2 |`,
      ts: 1_760_000_000_000 + i * 1000,
      ...(i % 2 ? {} : { state: 'answered' as const, via: 'chat' as const }),
    });
  }
  const file = join(dir, 'plan.md');
  writeFileSync(
    file,
    '# Saltmarsh signup\n\nThe ferry leaves at noon from the north dock.\n\nThe slipway opens in June.\n\n- [ ] one\n- [x] two\n\n> A quote\n\n```js\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[a link](https://example.com) and `code`.\n',
  );
  const doc = String(
    (await post(`/workspaces/${ws}/docs`, { docId: 'plan', type: 'markdown', sourceUrl: file })).docId,
  );
  await fetch(`${base}/workspaces/${ws}/docs/${doc}`);
  const ydoc = await until('the doc', () => handle.docStore.get(doc)?.ydoc ?? null);
  const comment = async (needle: string, extra: object = {}) => {
    const walk = prose.walkProse(prose.getProseFragment(ydoc));
    const at = walk.plainText.indexOf(needle);
    const seg = walk.segments.find((g) => at >= g.docOffset && at < g.docOffset + g.length);
    if (!seg) throw new Error(`no ${needle}`);
    const rel = (i: number) =>
      Array.from(
        Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(seg.node, i - seg.docOffset)),
      );
    await post(`/workspaces/${ws}/docs/${doc}/threads`, {
      author: AGENT,
      text: `About the ${needle}?`,
      anchor: {
        kind: 'text-range',
        startRel: rel(at),
        endRel: rel(at + needle.length),
        snippet: { text: needle },
      },
      ...extra,
    });
  };
  await comment('north dock');
  await comment('slipway', {
    review: {
      shape: 'decision',
      headline: 'Open the slipway in June?',
      options: [
        { id: 'o-yes', label: 'Yes' },
        { id: 'o-no', label: 'No' },
      ],
    },
  });
  await post(`/workspaces/${ws}/docs/${doc}/find_and_replace`, {
    find: 'at noon',
    replace: 'at dusk',
    suggest: true,
    author: AGENT,
  });

  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...a: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=Alice', '-c', 'user.email=alice@example.invalid', ...a], {
      encoding: 'utf8',
    }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'app.js'), "const port = 'riverbend';\nfunction dock(b) {\n  return b.berth;\n}\nconst tide = 1;\n");
  writeFileSync(join(repo, 'notes.md'), '# Notes\n\nThe ferry leaves at noon.\n\nThe old pier stays shut.\n\nLast line.\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const from = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'app.js'), "const port = 'harborlight';\nfunction dock(b) {\n  const berth = b.berth ?? 0; // new\n  return berth;\n}\nconst tide = 10;\n");
  writeFileSync(join(repo, 'notes.md'), '# Notes\n\nThe ferry leaves at dusk.\n\nLast line.\n\nA new line.\n');
  git('add', '-A');
  git('commit', '-qm', 'target');
  const review = (await post(`/workspaces/${ws}/attachments`, {
    repo,
    base: from,
    target: git('rev-parse', 'HEAD'),
    owner: repo,
  })) as { files?: Array<{ docId: string; relPath?: string }> };
  const member = (n: string) => review.files?.find((f) => f.relPath === n)?.docId ?? `no-${n}`;
  const diff = member('app.js');
  const redline = member('notes.md');
  const board = `/workspaces/${ws}`;
  // A ticket item that names the doc: the bar at the doc's foot.
  const dock = handle.tasks.addReviewItem(
    tasks[1] as string,
    {
      shape: 'decision',
      headline: 'Is the signup page ready?',
      detail: `Read [the page](${board}/docs/${doc}).\n\nIt has \`code\`.\n\n\`\`\`\nconst a = 1;\n\`\`\``,
      options: [
        { id: 'y', label: 'Ready' },
        { id: 'n', label: 'Not yet' },
      ],
    },
    { actor: { id: LEAD.agentId, name: LEAD.agentName, kind: 'agent' } },
  );
  if (!dock.ok) throw new Error('dock item refused');
  const chartFile = join(dir, 'charts.mdx');
  writeFileSync(chartFile, `# Charts\n\n${LINE}\n\nBetween.\n\n${BARS('vertical')}\n\nAnd.\n\n${WATERFALL}\n\nEnd.\n`);
  const charts = String(
    (await post(`${board}/docs`, { docId: 'charts', type: 'markdown', sourceUrl: chartFile })).docId,
  );
  const mockFile = join(dir, 'mock.html');
  const mockHtml = '<!doctype html><title>Harborlight mock</title><h1>Dock</h1><p>A mock.</p>';
  writeFileSync(mockFile, mockHtml);
  const mock = String(
    (await post(`${board}/docs`, { docId: 'mock', type: 'mockup', sourceUrl: mockFile })).docId,
  );
  await post(`${board}/docs:attach`, { docId: mock });
  const white = String((await post(`${board}/whiteboards`, { title: 'Riverbend plan' })).url);
  const home2 = await goalsHome(dir, appDist, widgetDist);
  const still = standalone(base, mockHtml);
  const nav = (n: string) =>
    `(() => { const b = document.querySelector('.board-nav-item[data-nav="${n}"]'); if (!b) return false; b.click(); return true; })()`;
  const click = (sel: string) =>
    `(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`;
  const chat = `(() => { const b = document.querySelector('[data-lead-chat="button"]')?.shadowRoot?.querySelector('button'); if (!b) return false; b.click(); return true; })()`;
  const banner = `document.querySelector('meeting-banner')?.shadowRoot?.querySelector('.banner')`;
  const coach = `document.querySelector('.coach-card-host')?.shadowRoot?.querySelector('.cw-coach')`;
  const dockRoot = `document.querySelector('.doc-dock-host')?.shadowRoot`;
  const chatOpen = `!!document.querySelector('[data-lead-chat="layer"]')?.shadowRoot?.querySelector('.lc-list')?.textContent.includes('Message 7')`;
  /** name, path, what says it has drawn, then clicks each followed by a read. */
  const pages: Array<[string, string, string, Array<[string, string, string?]>]> = [
    ['home', '/', `document.querySelectorAll('#inbox .inbox-rows > .inbox-row').length > 1 && document.activeElement?.id === 'inbox'`, [
      ['inbox-cursor', 'key:j', `!!document.querySelector('.inbox-row-cursor')`],
      ['inbox-open', 'key:o', `/Message \\d text/.test(document.querySelector('.inbox-row-open .inbox-msg')?.textContent ?? '')`],
      ['inbox-snooze', click('.inbox-row-open [data-act="snooze"]'), `!!document.querySelector('.inbox-modal')`],
      ['inbox-closed', 'key:Escape', `!document.querySelector('.inbox-modal')`],
      ['inbox-keys', 'key:?', `!!document.querySelector('.inbox-keys')`],
      ['inbox-keys-closed', 'key:Escape', `!document.querySelector('.inbox-keys')`],
      ['inbox-toast', 'key:e', `!!document.querySelector('.inbox-toast:not([hidden]) button')`],
    ]],
    ['home-offer', '/?cw=offer', `${banner}?.textContent.includes('Saltmarsh call')`, [
      ['failed', `(() => { ${banner}.querySelector('button.primary').click(); return true; })()`, `!!${banner}?.querySelector('.error')`],
    ]],
    ['home-joined', '/?cw=joined', `!!${banner}?.classList.contains('joined')`, []],
    ['home-goals', `${home2.base}/`, `!!document.querySelector('.goalbar .goal-top') && !!document.querySelector('[data-remote-item]')`, [
      ['by-goal', click('label[for="goal-view-goals"]'), `document.querySelector('#goal-view-goals').checked`],
      ['remote-item', click('.goal-view-goals [data-remote-item]'), `!document.getElementById('remote-item').hidden && !!document.querySelector('#remote-item .board-walk-title')`],
    ]],
    ['board-coach', `${board}?cw=coach`, `!!${coach}`, [
      ['why', `(() => { ${coach}.querySelectorAll('.cw-coach-acts button')[1].click(); return true; })()`, `!!${coach}?.querySelector('.cw-coach-why')`],
    ]],
    ['charts', `${board}/docs/${charts}`, `document.querySelectorAll('svg .mdx-bar-value, svg.mdx-chart, .mdx-chart svg').length > 1 && document.querySelector('.ProseMirror')?.textContent.includes('End.')`, []],
    ['mock', `${board}/mockups/${mock}`, `!!document.querySelector('.cw-host-nav') && !!document.querySelector('.cw-bar')`, [
      ['comments', click('.cw-comments')],
    ]],
    ['whiteboard', white, `!!document.querySelector('.excalidraw canvas')`, []],
    ...still.paths.map((p): [string, string, string, []] => [
      `page${p.replace('/', '-')}`,
      `${still.base}${p}`,
      p === '/waiting-stuck' ? `document.querySelector('#cw-wait')?.dataset.state === 'stuck'` : `document.readyState === 'complete' && document.body.textContent.trim().length > 10`,
      [],
    ]),
    ['board', board, `!!document.querySelector('.board-nav-item[data-nav]') && document.body.textContent.includes('Paint the slipway')`, [
      ['tasks', nav('tasks')],
      ['library', nav('library')],
      ['activity', nav('activity')],
      ['settings', click('#board-nav-settings')],
    ]],
    ['task', `${board}?task=${T0}`, `!!document.querySelector('.board-detail')?.textContent.includes('Ship the Saltmarsh notes today')`, [
      ['chat', chat, chatOpen],
    ]],
    ['doc', `${board}/docs/${doc}`, `!!document.querySelector('.ProseMirror')?.textContent.includes('dusk') && !!document.querySelector('#shell[data-rp-comments]')`, [
      ['comments', click('#toggle-threads')],
      ['chat', chat, chatOpen],
      ['split', `(() => { const b = document.querySelector('.rp-split') ?? [...document.querySelectorAll('*')].map((e) => e.shadowRoot?.querySelector('.rp-split')).find(Boolean); if (!b) return false; b.click(); return true; })()`],
      ['dock-open', `(() => { const b = ${dockRoot}?.querySelector('.cw-dock-item'); if (!b) return false; b.click(); return true; })()`, `!!${dockRoot}?.querySelector('.cw-dock-scrim .doc-dock-md')`],
    ]],
    ['diff', `${board}/docs/${encodeURIComponent(diff)}`, `[...document.querySelectorAll('.cm-line')].some((l) => l.textContent.startsWith('const tide = 10'))`, []],
    ['redline', `${board}/docs/${encodeURIComponent(redline)}`, `!!document.querySelector('.ProseMirror ins.cw-ins') && !!document.querySelector('del.cw-del, .cw-balloon, .cw-del-chip')`, []],
    ['settings', '/settings', `(document.getElementById('settings-root')?.children.length ?? 0) > 0 && !/Loading/.test(document.body.textContent)`, []],
    ['access', '/access', `(document.getElementById('settings-root')?.children.length ?? 0) > 0 && !/Loading/.test(document.body.textContent)`, []],
    ['signin', '/signin', `!!document.querySelector('input') && !document.body.textContent.includes('not_found')`, []],
  ];
  const owner = signedInPerson(handle, dataDir, base, { email: OWNER_EMAIL });
  const [name, value] = (owner.headers.cookie ?? '').split(/=(.*)/s);
  const reads: Record<string, unknown> = {};
  const missed: string[] = [];
  for (const [width, height, dark] of [
    [1180, 820, false],
    [430, 932, false],
    [1180, 820, true],
  ] as const) {
    if (OWN && (dark || width !== 1180)) continue;
    const b = await launchChrome(
      resolveChromeBin(undefined),
      (p) => chromeLaunchArgs({ width, height }, p),
      STARTUP_TIMEOUT_MS,
      `colors${width}${process.pid}`,
      (s) => {
        browsers.push(s);
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    const send = cdp.send.bind(cdp);
    cdp.send = (m, p, sid) => withTimeout(send(m, p, sid), 30_000, `${m} ${String(p?.expression ?? '').slice(0, 80)}`);
    cdp.on('Page.javascriptDialogOpening', (d) => {
      step(`dialog: ${JSON.stringify(d)}`);
      void send('Page.handleJavaScriptDialog', { accept: false });
    });
    for (const d of ['Page', 'Runtime', 'Network']) await cdp.send(`${d}.enable`);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 1100,
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }],
    });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}
        (() => {
          const want = new URLSearchParams(location.search).get('cw');
          if (want === 'offer' || want === 'joined') {
            window.open = () => null;
            const real = window.fetch;
            window.fetch = (u, init) => {
              const s = String(u?.url ?? u);
              if (s.endsWith('/api/calendar/events')) return Promise.resolve(Response.json({ events: [{ id: 'e1', title: 'Saltmarsh call',
                startTime: new Date(Date.now() + 300000).toISOString(), endTime: null, hasMeetingLink: true, joinable: true,
                joined: want === 'joined', docUrl: '/x' }] }));
              if (s.includes('/calendar/events/')) return Promise.resolve(Response.json({ message: 'The bot could not join.' }, { status: 500 }));
              return real(u, init);
            };
          }
          if (want === 'coach') {
            const Real = window.EventSource;
            window.EventSource = function (url, init) {
              if (!String(url).startsWith('/coach/stream')) return new Real(url, init);
              const t = new EventTarget();
              t.close = () => {};
              setTimeout(() => t.dispatchEvent(new MessageEvent('coach', { data: JSON.stringify({ type: 'moment', moment: {
                id: 'm-1', at: Date.now(), name: 'Coach', line: 'Ship the Saltmarsh notes before lunch.', goal: 'Friday holds' } }) })), 50);
              return t;
            };
          }
        })();${
          CONTROL || OWN
            ? `document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style');
             s.textContent = ':root{${
               OWN
                 ? ownNames()
                 : CONTROLS.map((n) => `${n}:rgb(1,2,3) !important`).join(';')
             }}';
             document.head.append(s); });`
            : ''
        }`,
    });
    for (const [page, path, ready, clicks] of pages) {
      if (dark && page !== 'doc' && page !== 'redline') continue;
      const tag = `${page}@${width}${dark ? '-dark' : ''}`;
      const ok = async (what: string, expr: string) =>
        until(what, async () => ((await cdp.evaluate(expr)) ? true : null), 20_000).then(
          () => true,
          () => {
            missed.push(what);
            step(`missed ${what}`);
            return false;
          },
        );
      const read = async (n: string) => {
        // Drawn and still: two equal element counts a second apart.
        let last = -1;
        await until(`${n} still`, async () => {
          const c = Number(await cdp.evaluate(`document.querySelectorAll('*').length`));
          const same = c === last;
          last = c;
          if (!same) await sleep(1000);
          return same ? true : null;
        }).catch(() => missed.push(`${n} still`));
        step(`read ${n}`);
        reads[n] = await cdp.evaluate(READ);
        if (SHOTS) {
          step('shot');
          const png = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
          writeFileSync(join(SHOTS, `${n.replace(/\W+/g, '-')}.png`), Buffer.from(png.data, 'base64'));
        }
      };
      step(tag);
      // One host, two servers: the cookie of the one about to be opened.
      const at2 = home2.cookie.indexOf('=');
      const mine = path.startsWith(home2.base)
        ? { name: home2.cookie.slice(0, at2), value: home2.cookie.slice(at2 + 1) }
        : { name, value };
      await cdp.send('Network.setCookie', { ...mine, url: base, httpOnly: true, sameSite: 'Lax' });
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: path.startsWith('http') ? path : `${base}${path}` });
      await withTimeout(loaded, 30_000, tag);
      await ok(`${tag} drawn`, ready);
      await read(tag);
      for (const [what, act, then] of clicks) {
        if (act.startsWith('key:')) await press(cdp, act.slice(4));
        else if (!(await cdp.evaluate(act))) {
          missed.push(`${tag} ${what}: nothing to click`);
          continue;
        }
        if (then) await ok(`${tag} ${what}`, then);
        else await sleep(500);
        await read(`${tag} ${what}`);
      }
    }
    cdp.close();
  }
  writeFileSync(OUT, JSON.stringify({ reads, missed }));
  step(`missed: ${JSON.stringify(missed)}`);
  for (const b of browsers) await stopBrowser(b.proc, b.profile);
  still.stop();
  await home2.stop();
  await handle.stop();
}
await main();
process.exit(0);
