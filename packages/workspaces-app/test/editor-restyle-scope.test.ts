/**
 * A keystroke in the doc editor re-styles what it touched, not the page.
 *
 * A `:has()` rule is re-checked whenever a node is inserted anywhere under
 * the element it keys on. Five of them keyed on `body`, `#editor-pane` and
 * `#editor`, so every character typed, and every leader line the margin
 * redrew, re-styled ~3,500 elements, up to five times a key: ~11 ms of a
 * ~40 ms keystroke at 1180x820, measured in a Chrome trace. The state they
 * read is now written as classes by the code that changes it, and these
 * tests hold both halves: the sheets keep no `:has()` on an ancestor of the
 * editor, and the classes follow the state they stand for.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FLOAT_IN_MARGIN_CLASS, FLOAT_SHOWN_CLASS, floatDock } from '../src/float-dock.ts';
import { HAS_LIVE_ZONE_CLASS, createMeetingLiveZone } from '../src/meeting-live-zone.ts';
import { IPAD, PHONE, installSheets, setViewport, styleOf } from './css-harness.ts';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Every selector in the installed sheets, media blocks included. */
function selectors(): string[] {
  const out: string[] = [];
  const walk = (rules: CSSRuleList): void => {
    for (const r of Array.from(rules)) {
      if (r instanceof CSSStyleRule) out.push(r.selectorText);
      else if ('cssRules' in r) walk((r as CSSGroupingRule).cssRules);
    }
  };
  for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules);
  return out;
}

/** The compound each `:has(` in `selector` is attached to, e.g.
 *  `#editor-pane:has(> .x) #editor` gives `#editor-pane`. */
function hasSubjects(selector: string): string[] {
  const out: string[] = [];
  let at = selector.indexOf(':has(');
  while (at !== -1) {
    let start = at;
    let depth = 0;
    while (start > 0) {
      const c = selector[start - 1];
      if (c === ')') depth++;
      else if (c === '(') {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && /[\s>+~,]/.test(c ?? '')) break;
      start--;
    }
    const compound = selector.slice(start, at).replace(/:not\($/, '');
    if (compound) out.push(compound);
    at = selector.indexOf(':has(', at + 1);
  }
  return out;
}

describe('no :has() rule keys on the editor or anything above it', () => {
  let removeSheets = () => {};
  beforeEach(() => {
    removeSheets = installSheets('tokens.css', 'styles.css', 'doc.css');
  });
  afterEach(() => removeSheets());

  it('in the sheets a doc page loads', () => {
    document.body.innerHTML =
      '<section id="editor-pane"><div id="editor" class="prose redline-layout"><div class="ProseMirror"></div></div></section>';
    const chain = [
      document.documentElement,
      document.body,
      document.getElementById('editor-pane'),
      document.getElementById('editor'),
    ] as Element[];
    const offenders = selectors().filter((sel) =>
      hasSubjects(sel).some((compound) =>
        chain.some((el) => {
          try {
            return el.matches(compound.replace(/:not\(.*$/, ''));
          } catch {
            return false;
          }
        }),
      ),
    );
    expect(offenders).toEqual([]);
  });

  it('positive control: the scan finds a rule of the shape it rejects', () => {
    const style = document.createElement('style');
    style.textContent = '#editor:has(> .probe) > .ProseMirror { color: red; }';
    document.head.append(style);
    document.body.innerHTML = '<div id="editor"></div>';
    const editor = document.getElementById('editor') as Element;
    const found = selectors().filter((s) => hasSubjects(s).some((c) => editor.matches(c)));
    style.remove();
    expect(found).toContain('#editor:has(> .probe) > .ProseMirror');
  });
});

describe('the classes follow the state the rules read', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    document.body.className = '';
  });

  it('the dock tells <body> when a float shows, and when the row is in the column', async () => {
    const pane = document.createElement('section');
    document.body.append(pane);
    const dock = floatDock(pane);
    const float = document.createElement('button');
    float.className = 'plan-float';
    float.hidden = true;
    dock.append(float);
    await flush();
    expect(document.body.classList.contains(FLOAT_SHOWN_CLASS)).toBe(false);

    float.hidden = false;
    await flush();
    expect(document.body.classList.contains(FLOAT_SHOWN_CLASS)).toBe(true);
    expect(document.body.classList.contains(FLOAT_IN_MARGIN_CLASS)).toBe(false);

    dock.classList.add('is-floating');
    await flush();
    expect(document.body.classList.contains(FLOAT_IN_MARGIN_CLASS)).toBe(true);

    float.remove();
    await flush();
    expect(document.body.classList.contains(FLOAT_SHOWN_CLASS)).toBe(false);
    expect(document.body.classList.contains(FLOAT_IN_MARGIN_CLASS)).toBe(false);
  });

  it('a dock taken off the page with its float still showing clears <body>', async () => {
    const pane = document.createElement('section');
    document.body.append(pane);
    const dock = floatDock(pane);
    const float = document.createElement('button');
    float.className = 'plan-float';
    dock.append(float);
    dock.classList.add('is-floating');
    await flush();
    expect(document.body.classList.contains(FLOAT_SHOWN_CLASS)).toBe(true);

    dock.remove();
    await flush();
    expect(document.body.classList.contains(FLOAT_SHOWN_CLASS)).toBe(false);
    expect(document.body.classList.contains(FLOAT_IN_MARGIN_CLASS)).toBe(false);
  });

  it('the live zone marks its parent while it shows, and only then', () => {
    const parent = document.createElement('div');
    document.body.append(parent);
    let clock = 100_000;
    const zone = createMeetingLiveZone({ parent, now: () => clock });
    zone.begin(clock);
    expect(parent.classList.contains(HAS_LIVE_ZONE_CLASS)).toBe(false);
    zone.onTurn({ turn: 0, text: 'Riverbend', final: false });
    expect(parent.classList.contains(HAS_LIVE_ZONE_CLASS)).toBe(true);
    clock += 1;
    zone.end();
    expect(parent.classList.contains(HAS_LIVE_ZONE_CLASS)).toBe(false);
    zone.onTurn({ turn: 1, text: 'Saltmarsh', final: false });
    zone.destroy();
    expect(parent.classList.contains(HAS_LIVE_ZONE_CLASS)).toBe(false);
  });
});

describe('the body classes lift the voice button as the :has() rules did', () => {
  let removeSheets = () => {};
  beforeEach(() => {
    removeSheets = installSheets('tokens.css', 'styles.css', 'doc.css');
    document.body.replaceChildren();
    document.body.className = '';
  });
  afterEach(() => {
    removeSheets();
    setViewport(IPAD);
  });
  const lift = () => styleOf(document.body).getPropertyValue('--voice-rail-lift').trim();

  it('136px while a float shows in the comment column', () => {
    setViewport(IPAD);
    document.body.classList.add(FLOAT_SHOWN_CLASS, FLOAT_IN_MARGIN_CLASS);
    expect(lift()).toBe('136px');
  });

  it('60px on a phone whenever a float shows', () => {
    setViewport(PHONE);
    document.body.classList.add(FLOAT_SHOWN_CLASS);
    expect(lift()).toBe('60px');
  });

  it('control: nothing while no float shows', () => {
    setViewport(IPAD);
    document.body.classList.add(FLOAT_IN_MARGIN_CLASS);
    expect(lift()).toBe('');
  });
});
