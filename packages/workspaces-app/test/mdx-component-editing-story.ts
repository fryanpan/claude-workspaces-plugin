/**
 * The doc and the three components `mdx-component-editing-browser-driver.ts`
 * opens: one that edits its own words in a text box, one that offers no
 * editing, and one that puts the doc's editor on one of its steps. What the first is asked and told is kept on `window` for the
 * driver to read.
 */
export const WORDS = 'The ferry runs hourly.';
export const ALICE = 'Alice says: ';
export const BOB = ' Bob agrees.';

/** Draws the words between its tags, and edits them in a text box. */
export const STORY = `export default function mount(el, props, state, source) {
  const page = window;
  page.storyDraws = (page.storyDraws ?? 0) + 1;
  page.storySource = source;
  page.storyBuilt = props.children.map((n) => n.textContent).join('');
  const words = document.createElement('p');
  words.className = 'story-words';
  const box = document.createElement('textarea');
  box.className = 'story-box';
  box.hidden = true;
  el.append(words, box);
  const span = () => {
    const text = source.text();
    return { from: text.indexOf('>') + 1, to: text.lastIndexOf('<') };
  };
  const read = () => source.text().slice(span().from, span().to);
  words.textContent = read();
  let last = read();
  box.addEventListener('input', () => {
    const out = source.edit([{ ...span(), insert: box.value }]);
    if (!out.ok) page.storyLost?.push('refused: ' + out.error);
    last = box.value;
  });
  const stop = source.on((_text, by) => {
    const next = read();
    words.textContent = next;
    if (by === 'here' && next === box.value) return;
    let same = 0;
    while (same < last.length && last[same] === next[same]) same++;
    const moved = box.selectionStart > same ? next.length - last.length : 0;
    const caret = box.selectionStart + moved;
    box.value = next;
    last = next;
    box.setSelectionRange(caret, caret);
  });
  source.onEdit((on) => {
    box.hidden = !on;
    if (on) {
      box.value = last = read();
      box.focus();
    }
    source.setEditing(on);
  });
  return () => {
    page.storyCleanups = (page.storyCleanups ?? 0) + 1;
    stop();
  };
}
`;

/** Run in a page: lists in `window.storyLost` whatever could cost the text box
 *  a key from now on: its focus going, to what and by whose call, and a write
 *  refused. */
export const WATCH_BOX = `(() => {
  const lost = (window.storyLost = []);
  const name = (el) => (el ? el.tagName + '.' + el.className : 'nothing');
  const calls = [];
  for (const verb of ['focus', 'blur']) {
    const was = HTMLElement.prototype[verb];
    HTMLElement.prototype[verb] = function (...args) {
      calls.push(verb + ' on ' + name(this) + (new Error().stack ?? '').split('\\n').slice(2, 6).join(''));
      return was.apply(this, args);
    };
  }
  document.addEventListener('focusout', (e) => {
    if (!(e.target instanceof HTMLTextAreaElement)) return;
    lost.push('focus to ' + name(e.relatedTarget) + ' after ' + (calls.at(-1) ?? 'no call'));
  }, true);
  window.addEventListener('blur', () => lost.push('the window lost focus'));
  return true;
})()`;

/** Draws one line, and never asks for the Edit button. */
export const PLAIN = `export default function mount(el) {
  const line = document.createElement('p');
  line.className = 'plain-words';
  line.textContent = 'Pier notes';
  el.append(line);
}
`;

/** Edits the step about the mill with the doc's own editor. */
export const STEPS = `export default function mount(el, props, state, source) {
  const page = window;
  page.stepsDraws = (page.stepsDraws ?? 0) + 1;
  page.stepsSource = source;
  const host = document.createElement('div');
  host.className = 'steps-text';
  el.append(host);
  let text = null;
  source.onEdit((on) => {
    text?.destroy();
    text = null;
    if (on) {
      const all = source.text();
      const from = all.indexOf('The mill');
      text = source.richText(host, source.range(from, all.indexOf('</p>', from)));
      text.focus();
    }
    source.setEditing(on);
  });
}
`;

const STEPS_TAG = `<Steps id="mill">
<p>The pier opens at noon.</p>
<p>The mill grinds barley.</p>
<p>Herons nest on the roof.</p>
</Steps>`;

const PLAIN_TAG = '<Plain id="pier" />';

export const DOC = `# Harborlight ferry

The ferry log.

import Story from './parts/story.tsx'
import Plain from './parts/plain.tsx'
import Steps from './parts/steps.tsx'

<Story id="ferry">${WORDS}</Story>

${PLAIN_TAG}

${STEPS_TAG}

Riverbend notes below.
`;
