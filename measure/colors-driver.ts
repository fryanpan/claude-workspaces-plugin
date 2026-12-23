#!/usr/bin/env bun
/**
 * Measuring only, never merged. Copied into packages/workspaces-app/test/ of
 * one checkout, it starts that checkout's server on that checkout's client,
 * opens each page in headless Chrome at two widths, and writes the computed
 * colors of every element (open shadow roots and ::before/::after included)
 * and of every rule in every stylesheet, matched or not.
 */
import { type ChildProcess, execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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
import { LeadChatLog } from '../../server/src/lead-chat/log.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { signedInPerson } from '../../server/test/signed-in-person.ts';
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';

const OUT = process.env.OUT ?? '';
const SHOTS = process.env.SHOTS;
const CONTROL = process.env.CONTROL === '1';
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
      const key = p + '>' + el.localName + (cls ? '.' + cls : '') + '[' + [...el.parentNode.children].indexOf(el) + ']';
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
  const handle: ServerHandle = createServer({
    port: 0,
    dataDir,
    widgetDistDir: widgetDist,
    markdownAppDistDir: appDist,
    requireSignInToWrite: false,
    ownerEmail: OWNER_EMAIL,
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
  const nav = (n: string) =>
    `(() => { const b = document.querySelector('.board-nav-item[data-nav="${n}"]'); if (!b) return false; b.click(); return true; })()`;
  const click = (sel: string) =>
    `(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`;
  const chat = `(() => { const b = document.querySelector('[data-lead-chat="button"]')?.shadowRoot?.querySelector('button'); if (!b) return false; b.click(); return true; })()`;
  const chatOpen = `!!document.querySelector('[data-lead-chat="layer"]')?.shadowRoot?.querySelector('.lc-list')?.textContent.includes('Message 7')`;
  /** name, path, what says it has drawn, then clicks each followed by a read. */
  const pages: Array<[string, string, string, Array<[string, string, string?]>]> = [
    ['home', '/', `!!document.querySelector('#landing-boards') && !!document.querySelector('.home-nav')`, []],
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
    ]],
    ['diff', `${board}/docs/${encodeURIComponent(diff)}`, `[...document.querySelectorAll('.cm-line')].some((l) => l.textContent.startsWith('const tide = 10'))`, []],
    ['redline', `${board}/docs/${encodeURIComponent(redline)}`, `!!document.querySelector('.ProseMirror ins.cw-ins') && !!document.querySelector('del.cw-del, .cw-balloon, .cw-del-chip')`, []],
    ['settings', '/settings', `(document.getElementById('settings-root')?.children.length ?? 0) > 0 && !/Loading/.test(document.body.textContent)`, []],
    ['access', '/access', `(document.getElementById('settings-root')?.children.length ?? 0) > 0 && !/Loading/.test(document.body.textContent)`, []],
    ['signin', '/signin', `document.body.children.length > 0`, []],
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
    await cdp.send('Network.setCookie', { name, value, url: base, httpOnly: true, sameSite: 'Lax' });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}${
        CONTROL
          ? `document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style');
             s.textContent = ':root{--home-fg:rgb(1,2,3) !important;--accent-fill-hover:rgb(1,2,3) !important;--bg-control-hover:rgb(1,2,3) !important;--diff-add-bg:rgb(1,2,3) !important;--chat-agent-bg:rgb(1,2,3) !important;--signin-fill-hover:rgb(1,2,3) !important;--danger-fg:rgb(1,2,3) !important}';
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
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${base}${path}` });
      await withTimeout(loaded, 30_000, tag);
      await ok(`${tag} drawn`, ready);
      await read(tag);
      for (const [what, act, then] of clicks) {
        if (!(await cdp.evaluate(act))) {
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
  await handle.stop();
}
await main();
process.exit(0);
