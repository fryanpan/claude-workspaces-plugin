/**
 * The colors a page draws come from variables named for their job
 * (styles.css, "COLOR ROLES"), so a theme is a set of values and no rules.
 *
 * Read by installing the page's sheets, then a theme that redefines a few
 * roles, and comparing what elements compute to. The lead chat repeats each
 * value as a fallback, because it also draws on pages without the app's
 * sheets; the last block holds the two to the same color.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CHANNEL_STYLES } from '../src/lead-chat/lead-chat-channels.ts';
import { COMPOSER_STYLES } from '../src/lead-chat/lead-chat-composer-styles.ts';
import { MEETING_STYLES } from '../src/lead-chat/lead-chat-meeting-view.ts';
import { BUTTON_STYLES, LAYER_STYLES } from '../src/lead-chat/lead-chat-styles.ts';
import { WIZARD_STYLES } from '../src/lead-chat/lead-chat-wizard.ts';
import { IPAD, attach, installSheets, setViewport, styleOf } from './css-harness.ts';

let cleanups: Array<() => void> = [];
const deviceSettings = (
  window as unknown as { happyDOM: { settings: { device: { prefersColorScheme: string } } } }
).happyDOM.settings.device;

afterEach(() => {
  for (const c of cleanups.reverse()) c();
  cleanups = [];
  deviceSettings.prefersColorScheme = 'light';
  document.body.replaceChildren();
});

function install(css: string): void {
  const node = document.createElement('style');
  node.textContent = css;
  document.head.appendChild(node);
  cleanups.push(() => node.remove());
}

const ground = (el: Element): string => {
  const s = styleOf(el);
  return s.backgroundColor || s.background;
};

/** An element under a chain of parents, each given as its class list. */
function chain(...classes: string[]): HTMLElement {
  let parent: HTMLElement = document.body;
  for (const c of classes) parent = attach(c, { parent });
  return parent;
}

describe('a theme redefines roles, not rules', () => {
  const THEME = `:root {
    --bg: rgb(1, 1, 1);
    --cw-on-fill: rgb(2, 2, 2);
    --cw-inverse-bg: rgb(3, 3, 3);
    --cw-highlight: rgb(4, 4, 4);
    --cw-diff-del-bg: rgb(5, 5, 5);
  }`;

  function doc(): Record<string, string> {
    document.body.replaceChildren();
    setViewport(IPAD);
    document.body.className = 'redline-mode';
    const editor = attach('', { attrs: { id: 'editor' } });
    const prose = attach('ProseMirror', { parent: editor });
    const caretPill = attach('comment-pill caret');
    const read = {
      ground: ground(caretPill),
      pillWords: styleOf(attach('comment-pill')).color,
      toast: ground(attach('', { attrs: { id: 'toast' } })),
      highlight: ground(attach('thread-range', { tag: 'span', parent: prose })),
      deleted: ground(attach('cw-del', { tag: 'del', parent: prose })),
    };
    document.body.className = '';
    return read;
  }

  it('moves each element whose role it names, and white text apart from the white page', () => {
    cleanups.push(installSheets('styles.css', 'doc.css'));
    const light = doc();
    for (const [name, value] of Object.entries(light)) expect(value, name).not.toBe('');
    install(THEME);
    expect(doc()).toEqual({
      ground: 'rgb(1, 1, 1)',
      pillWords: 'rgb(2, 2, 2)',
      toast: 'rgb(3, 3, 3)',
      highlight: 'rgb(4, 4, 4)',
      deleted: 'rgb(5, 5, 5)',
    });
  });
});

describe('a device set to dark', () => {
  it('draws a redline in the page’s own colors, since the page has no dark theme', () => {
    cleanups.push(installSheets('styles.css', 'doc.css'));
    install('@media (prefers-color-scheme: dark) { .dark-probe { color: rgb(9, 9, 9); } }');
    const read = (): Record<string, string> => {
      document.body.replaceChildren();
      setViewport(IPAD);
      document.body.className = 'redline-mode';
      const prose = attach('ProseMirror');
      const del = attach('cw-del', { tag: 'del', parent: prose });
      const out = {
        ground: ground(del),
        words: styleOf(del).color,
        label: styleOf(attach('cw-balloon-label')).color,
        probe: styleOf(attach('dark-probe')).color,
      };
      document.body.className = '';
      return out;
    };
    const { probe: lightProbe, ...light } = read();
    deviceSettings.prefersColorScheme = 'dark';
    const { probe: darkProbe, ...dark } = read();
    // Control: the device setting reaches the cascade.
    expect(lightProbe).not.toBe('rgb(9, 9, 9)');
    expect(darkProbe).toBe('rgb(9, 9, 9)');
    expect(light.ground).not.toBe('');
    expect(dark).toEqual(light);
  });
});

describe('the lead chat with and without the app’s sheets', () => {
  type Read = [
    what: string,
    classes: string[],
    prop: 'color' | 'ground' | 'borderTopColor',
    attrs?: Record<string, string>,
  ];
  const READS: Read[] = [
    ['--cw-chat-you-bg', ['lc-you', 'lc-msg-text'], 'ground'],
    ['--cw-chat-agent-bg', ['lc-agent', 'lc-msg-text'], 'ground'],
    ['--cw-chat-person-bg', ['lc-person', 'lc-msg-text'], 'ground'],
    ['--cw-chat-idle', ['lc-dot'], 'ground'],
    ['--cw-chat-done', ['lc-row-icon'], 'color'],
    ['--cw-chat-table-line', ['lc-md', 'TH'], 'borderTopColor'],
    ['--cw-chat-code-bg', ['lc-md', 'PRE'], 'ground'],
    ['--cw-chat-output-bg', ['lc-row-body', 'PRE'], 'ground'],
    ['--cw-chat-tile-bg', ['lc-tile'], 'ground'],
    ['--cw-chat-scrim', ['lc-scrim'], 'ground'],
    ['--cw-chat-alert', ['lc-tap'], 'color'],
    ['--cw-chat-alert-bg', ['lc-alert'], 'ground'],
    ['--cw-chat-alert-fg', ['lc-alert'], 'color'],
    ['--cw-chat-warn-fg', ['lc-meet-status lc-warn'], 'color'],
    ['--cw-chat-meeting-off', ['lc-meet-dot lc-off'], 'ground'],
    ['--cw-chat-face-bg', ['lc-face'], 'ground'],
    ['--cw-chat-face-fg', ['lc-face'], 'color'],
    ['--cw-chat-notes-bg', ['lc-notes'], 'ground'],
    ['--cw-chat-ink', ['lc-end'], 'ground'],
    ['--cw-chat-on-ink', ['lc-end'], 'color'],
    ['--cw-chat-fg-quiet', ['lc-wiz-note'], 'color'],
    ['--cw-chat-wizard-line', ['lc-wiz-opt'], 'borderTopColor'],
    ['--cw-chat-active', ['lc-wiz-opt is-on'], 'borderTopColor'],
    ['--cw-chat-person-fill', ['lc-av'], 'ground'],
    ['--cw-chat-lead-fill', ['lc-av lead'], 'ground'],
    ['--cw-chat-general-fill', ['lc-av general'], 'ground'],
    ['--cw-chat-selected-bg', ['lc-chan'], 'ground', { 'aria-selected': 'true' }],
    [
      '--cw-chat-paused-bg',
      ['BUTTON'],
      'ground',
      { 'data-listening': 'true', 'data-paused': 'true' },
    ],
    ['--cw-chat-wizard-line-soft', ['lc-wiz-docs', 'BUTTON'], 'borderTopColor'],
    ['--cw-chat-wizard-on-bg', ['lc-wiz-docs', 'BUTTON'], 'ground', { 'aria-selected': 'true' }],
    ['--cw-on-fill', ['lc-av'], 'color'],
  ];

  function readAll(): Record<string, string> {
    document.body.replaceChildren();
    setViewport(IPAD);
    const out: Record<string, string> = {};
    for (const [what, classes, prop, attrs] of READS) {
      const last = classes[classes.length - 1] ?? '';
      const parent = chain(...classes.slice(0, -1));
      const isTag = last === last.toUpperCase();
      const opts = { ...(isTag ? { tag: last.toLowerCase() } : {}), parent };
      // Second of two: the first in a list may draw no line above itself.
      if (isTag) attach('', opts);
      const el = attach(isTag ? '' : last, { ...opts, attrs });
      out[what] = prop === 'ground' ? ground(el) : styleOf(el)[prop];
    }
    return out;
  }

  const chatSheets = (): void =>
    install(
      [
        BUTTON_STYLES,
        LAYER_STYLES,
        COMPOSER_STYLES,
        MEETING_STYLES,
        WIZARD_STYLES,
        CHANNEL_STYLES,
      ].join(''),
    );

  it('keeps its colors on a page whose own design uses the plain names', () => {
    chatSheets();
    const bare = readAll();
    const own = READS.map(([what]) => `${what.replace('--cw-', '--')}: rgb(9, 9, 9);`).join('\n');
    install(`:root { ${own} } .own-probe { color: var(--on-fill); }`);
    expect(readAll()).toEqual(bare);
    // Control: the page's own names do reach an element that reads them.
    expect(styleOf(attach('own-probe')).color).toBe('rgb(9, 9, 9)');
  });

  it('is the same color for every role, and each role moves when a theme names it', () => {
    chatSheets();
    const bare = readAll();
    for (const [what, value] of Object.entries(bare)) expect(value, what).not.toBe('');
    cleanups.push(installSheets('styles.css'));
    // Spelling differs (`.07` and `0.07`), so compare without it.
    const plain = (r: Record<string, string>): Record<string, string> =>
      Object.fromEntries(
        Object.entries(r).map(([k, v]) => [k, v.replace(/\s/g, '').replace(/,\./g, ',0.')]),
      );
    expect(plain(readAll())).toEqual(plain(bare));
    const theme = READS.map(([what], i) => `${what}: rgb(${i + 1}, 0, 0);`).join('\n');
    install(`:root { ${theme} }`);
    expect(readAll()).toEqual(
      Object.fromEntries(READS.map(([what], i) => [what, `rgb(${i + 1}, 0, 0)`])),
    );
  });
});
