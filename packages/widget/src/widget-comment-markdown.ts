import { hideEscapes, showEscapes } from '@claude-workspaces/core/comment-escapes';
import { editTexts } from './edit/edit-diff-view.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * A comment's markdown, drawn rendered in a thread's popover on a mock or a
 * dev server: links, bold, italics, inline code, lists and fenced code, as a
 * doc page draws them (`workspaces-app/src/comment-markdown.ts`).
 *
 * The budgeted bundle draws a comment as its escaped words; this rewrites
 * each `.body` it finds from those words. It rides in `mic.js` and
 * `mockup-live.js` beside `widget-ask.ts` rather than in the budgeted bundle,
 * which it would have put over its ceiling (measured in the PR). The app's
 * renderer is not imported: it builds an HTML string and hydrates workspace
 * links through the app's title cache, none of which a guest page has.
 *
 * Comment text is untrusted, so every node is built with `createElement` and
 * text nodes; nothing here parses markup. A link is drawn only for an
 * `http:`, `https:` or `mailto:` address, and anything else stays its words.
 */

export const MD_CSS = [
  '.thread-popover .body p,.thread-popover .body ul,.thread-popover .body ol,.thread-popover .body pre{margin:0 0 4px}',
  '.thread-popover .body>:last-child{margin-bottom:0}',
  '.thread-popover .body ul,.thread-popover .body ol{padding-left:18px}',
  '.thread-popover .body a{color:#0969da}',
  '.thread-popover .body code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:#f6f8fa;border-radius:3px;padding:0 3px}',
  '.thread-popover .body pre{background:#f6f8fa;border-radius:4px;padding:6px;overflow-x:auto}',
  '.thread-popover .body pre code{padding:0}',
  '.cw-round-body[data-md]{white-space:normal}',
  '.cw-round-body[data-md] p,.cw-round-body[data-md] ul,.cw-round-body[data-md] ol{margin:0 0 6px}',
  '.cw-round-body[data-md]>:last-child{margin-bottom:0}',
  '.cw-round-body[data-md] ul,.cw-round-body[data-md] ol{padding-left:20px}',
].join('');

/**
 * One inline mark per alternative: code, bold, a link, `*italic*`,
 * `_italic_`, and a bare URL. Code is first so its contents are never marked;
 * a link's label and a mark's words are marked again inside. A bare URL is
 * kept as its text: board ids are base64url, and `w--_xK3_-P` is no italics.
 * Words stand right inside both ends of a mark, so `5 ** 4 ** 3` has none. The
 * text's escaped characters are already hidden (`core/comment-escapes.ts`).
 */
const INLINE =
  /`([^`]+)`|\*\*(?!\s)([^*]*[^*\s])\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w*])\*(?!\s)([^*]*[^*\s])\*(?!\*)|(?<!\w)_(?!\s)([^_]*[^_\s])_(?!\w)|(https?:\/\/[^\s()<>]+)/g;

/** The address a link may go to, or null when it may not be a link. */
function safeHref(url: string): string | null {
  try {
    const u = new URL(url, location.href);
    return /^(https?|mailto):$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

function el(tag: string, ...kids: Node[]): HTMLElement {
  const e = document.createElement(tag);
  e.append(...kids);
  return e;
}

/** Words as a text node, their escaped characters shown. */
const words = (s: string): Text => document.createTextNode(showEscapes(s));

function inline(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const [whole, code, bold, label, url, star, under, bare] = m;
    let node: Node;
    if (bare !== undefined) node = words(bare);
    else if (code !== undefined) node = el('code', words(code));
    else if (bold !== undefined) node = el('strong', inline(bold));
    else if (label !== undefined && url !== undefined) {
      const href = safeHref(showEscapes(url));
      if (!href) continue;
      const a = el('a', inline(label)) as HTMLAnchorElement;
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      node = a;
    } else node = el('em', inline(star ?? under ?? ''));
    out.append(words(text.slice(at, m.index)), node);
    at = m.index + whole.length;
  }
  out.append(words(text.slice(at)));
  return out;
}

const FENCE = /^\s{0,3}(```|~~~)/;
const ITEM = /^\s*(?:([-*+])|\d+[.)])\s+(.*)$/;

/** `text` as nodes: paragraphs, lists and fenced code, each line's marks
 *  drawn. A line break inside a paragraph is kept. */
export function renderMarkdown(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  let para: HTMLElement | null = null;
  let list: HTMLElement | null = null;
  let fence: string[] | null = null;
  const lines = text.split(/\r?\n/);
  for (const [i, written] of lines.entries()) {
    // A backslash ending a line is a line break, except in a code block, where
    // it is a shell command's own.
    const line = fence || i === lines.length - 1 ? written : written.replace(/\\$/, '');
    if (FENCE.test(line)) {
      if (fence) out.append(el('pre', el('code', document.createTextNode(fence.join('\n')))));
      fence = fence ? null : [];
      para = list = null;
      continue;
    }
    if (fence) {
      fence.push(line);
      continue;
    }
    const item = line.match(ITEM);
    if (item) {
      const tag = item[1] ? 'UL' : 'OL';
      if (list?.tagName !== tag) out.append((list = el(tag)));
      list.append(el('li', inline(hideEscapes(item[2] ?? ''))));
      para = null;
    } else if (!line.trim()) {
      para = list = null;
    } else {
      if (para) para.append(el('br'));
      else out.append((para = el('p')));
      para.append(inline(hideEscapes(line)));
      list = null;
    }
  }
  if (fence) out.append(el('pre', el('code', document.createTextNode(fence.join('\n')))));
  return out;
}

/**
 * An ask's round body as the markdown it was written in. The shared sheet
 * (`core/review-dock.ts`) wrote it as escaped words and has already turned
 * its safe links into anchors, so each anchor is spelled back as a link.
 */
function roundSource(body: HTMLElement): string {
  return Array.from(body.childNodes, (n) =>
    n instanceof HTMLAnchorElement
      ? `[${n.textContent ?? ''}](${n.getAttribute('href') ?? ''})`
      : (n.textContent ?? ''),
  ).join('');
}

/**
 * Draw every comment in the widget's popovers rendered, from now on. The base
 * bundle wrote each `.body` as the comment's escaped words, so its
 * `textContent` is the comment as written. A comment carrying page edits is
 * left alone: `edit/edit-diff-view.ts` finds those by their exact words and
 * draws their `~~` and `**` as a diff. The observer runs before the
 * popover is measured for its place (`widget-threads.ts`), so it is placed at
 * its rendered height.
 *
 * An ask's rounds — in the dock's sheet and in a thread's ask — are drawn the
 * same way, so a review item's bold, lists and links read as written there
 * too. They are swapped for a `<div>`, since a list cannot sit in a `<p>`.
 */
export function mountCommentMarkdown(widget: FeedbackWidgetEl): void {
  const shadow = widget.shadow;
  if (!shadow || shadow.querySelector('style[data-cw-md]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-cw-md', '');
  style.textContent = MD_CSS;
  shadow.append(style);
  const scan = (): void => {
    for (const round of shadow.querySelectorAll<HTMLElement>('.cw-round-body:not([data-md])')) {
      const div = document.createElement('div');
      div.className = round.className;
      div.dataset.md = '';
      div.append(renderMarkdown(roundSource(round)));
      round.replaceWith(div);
    }
    const bodies = shadow.querySelectorAll<HTMLElement>(
      '.thread-popover .comment .body:not([data-md])',
    );
    if (bodies.length === 0) return;
    const edits = editTexts(widget);
    for (const body of bodies) {
      body.dataset.md = '';
      if (body.classList.contains('cw-ed') || edits.has(body.textContent ?? '')) continue;
      body.replaceChildren(renderMarkdown(body.textContent ?? ''));
    }
  };
  new MutationObserver(scan).observe(shadow, { childList: true, subtree: true });
  scan();
}
