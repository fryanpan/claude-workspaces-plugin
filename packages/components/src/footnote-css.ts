/**
 * How a footnote looks, for the board's docs and for a published page alike.
 *
 * `NOTE_CSS` is the one source of the note's look. The board's build puts it
 * into `doc.css` where that file says `@note-css`
 * (`workspaces-app/scripts/doc-css.ts`); `footnotes.ts` puts it on a page.
 * Each colour, face and radius is a `--cw-fn-*` variable: `doc.css` sets them
 * from the board's own tokens, and a page that sets none gets the fallbacks,
 * which follow the page's own text colour. Both builds take the comments out:
 * `stripCssComments` on the board, `scripts/pack.ts` for a site.
 */
export const NOTE_CSS = `
/* The number in the text. Raised by \`top\`, not \`vertical-align: super\`:
   super is measured from the parent's font, and the number's parent is
   folded to 0, so the number floated barely above the baseline. A relative
   offset moves only the paint and the line-height is 0, so the line keeps
   its height. The text colour, not muted: the small size is subtlety
   enough. */
.cw-fn[data-cw-fn]::after,
.cw-fn-mark {
  display: inline;
  font: 400 11px / 0 var(--cw-fn-font, system-ui, sans-serif);
  position: relative;
  top: -0.75em;
  color: var(--cw-fn-fg, inherit);
  padding: 0 1px 0 2px;
  cursor: pointer;
}

/* The margin note. A caption, not a card: no box, no fill, no colour — the
   column already says "this is about the line beside it". */
.cw-fn-note {
  position: absolute;
  left: 4px;
  right: 4px;
  padding-left: 6px;
  font: 400 12px / 1.4 var(--cw-fn-font, system-ui, sans-serif);
  color: var(--cw-fn-muted, color-mix(in srgb, currentColor 65%, transparent));
  /* One line until the reader asks: the number and the start of the
     source, cut with an ellipsis. Every caption is the same height, so with none open the column
     never moves. */
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
/* Opened by a tap on the caption or its superscript, one at a time. The
   column restacks the captions below it; no transition. */
.cw-fn-note-open {
  white-space: normal;
  overflow: visible;
  cursor: auto;
}
/* The number that pairs a caption or a popover with its superscript in the
   text: the same face, size and colour as that superscript, so the eye reads
   them as one mark. Drawn from \`data-cw-fn-n\`, so it is never part of the
   note's own text (copying a caption copies the source, not "3"). */
.cw-fn-note::before,
.cw-fn-pop::before {
  content: attr(data-cw-fn-n);
  font: 400 10px / 0 var(--cw-fn-font, system-ui, sans-serif);
  vertical-align: super;
  color: var(--cw-fn-muted, inherit);
  padding: 0 2px;
  margin-right: 2px;
}
/* Pointing at either half shades both numbers, the same shade the
   superscript takes. No border, so the caption does not move. */
.cw-fn-note-on::before,
.cw-fn-mark-on {
  background: var(--cw-fn-hover, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 3px;
}

/* A link inside a note. Underlined, because here the line is an affordance
   rather than an annotation: it says "this is the part you can click". */
.cw-fn-link {
  color: inherit;
  text-decoration: underline;
  text-decoration-color: var(--cw-fn-line, color-mix(in srgb, currentColor 45%, transparent));
  text-underline-offset: 2px;
}
.cw-fn-link:hover,
.cw-fn-link:focus-visible {
  color: var(--cw-fn-fg, inherit);
  text-decoration-color: currentcolor;
}

/* A code span inside a note — in practice the provenance tag a fleet note
   ends with, \`[primary — read 2026-09-18]\`. Not a code chip: no monospace
   face, no fill, no border. A box would be the loudest thing in a caption
   whose own job is to be quiet, and the tag is prose — a word and a date. So
   it steps back a shade in size and weight of colour, which leaves the LINK
   the thing the eye lands on. Sized in \`em\` because a note is drawn at more
   than one size. */
.cw-fn-code {
  font-size: 0.92em;
  opacity: 0.8;
}

/* A footnote's leader is GREY, not the red the board's markup leaders
   inherit: the red says "something was deleted here", and a note is not a
   change. Dashed for a note the author has not confirmed.

   Written as a COMPOUND selector on purpose. \`.cw-leader\` is re-declared in
   doc.css's dark-scheme block, which sits after these rules, so a single
   class would tie on specificity and lose on order — the note's leader came
   out red in dark mode and only there. */
.cw-leader.cw-leader-fn,
.cw-leader.cw-leader-fn-unsure {
  stroke: var(--cw-fn-line, color-mix(in srgb, currentColor 45%, transparent));
  stroke-width: 1.25;
  opacity: 0.7;
}
.cw-leader.cw-leader-fn-unsure {
  stroke-dasharray: 2 3;
}

/* The card a tap on the superscript opens where there is no margin. */
.cw-fn-pop {
  position: absolute;
  z-index: 4;
  box-sizing: border-box;
  max-width: 420px;
  padding: 7px 10px;
  border: 1px solid var(--cw-fn-border, color-mix(in srgb, CanvasText 20%, Canvas));
  border-radius: var(--cw-fn-radius, 5px);
  background: var(--cw-fn-bg, Canvas);
  box-shadow: 0 2px 8px rgb(0 0 0 / 6%);
  font: 400 13px / 1.45 var(--cw-fn-font, system-ui, sans-serif);
  color: var(--cw-fn-muted, color-mix(in srgb, CanvasText 65%, Canvas));
}
.cw-fn-pop-unsure {
  border-style: dashed;
}

@media print {
  .cw-fn-pop,
  .cw-fn-note {
    display: none;
  }
}
`;

/** What a published page needs that the board's own chrome does for it: the
 *  column, the popover's reset, and a host stylesheet kept out of a note.
 *  Everything in both sheets is nested under `.cw-fn-page`, the class the
 *  mount puts on the text, so a site's own `article p` or `.post a` rule does
 *  not win over a note's. */
const PAGE_CSS = `
&.cw-fn-positioned { position: relative; }
.cw-fn-sup {
  position: static;
  font-size: 0;
  line-height: 0;
  vertical-align: baseline;
}
/* A finger's worth of target around an 11px number. */
.cw-fn-mark::after {
  content: '';
  position: absolute;
  inset: -8px -6px;
}
.cw-fn-margin { position: absolute; top: 0; }
.cw-fn-margin[hidden] { display: none; }
.cw-fn-leaders {
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 1px;
  max-width: none;
  overflow: visible;
  pointer-events: none;
}
.cw-leader { fill: none; }
.cw-fn-pop {
  inset: auto;
  margin: 0;
  max-height: 45vh;
  overflow: auto;
}
:is(.cw-fn-note, .cw-fn-pop) :is(p, ul, ol, li, blockquote) {
  font: inherit;
  color: inherit;
  max-width: none;
  margin: 0;
  padding: 0;
}
:is(.cw-fn-note, .cw-fn-pop) p + p { margin-top: 6px; }
:is(.cw-fn-note, .cw-fn-pop) > p:first-child { display: inline; }
:is(.cw-fn-note, .cw-fn-pop) .cw-fn-code {
  font-family: inherit;
  color: inherit;
  padding: 0;
  border: 0;
  background: none;
}
.cw-fn-note:not(.cw-fn-note-open) :is(p, ul, ol, li, blockquote) {
  display: inline;
  margin: 0 4px 0 0;
}
.cw-fn-note:not(.cw-fn-note-open) br { display: none; }
@media print {
  .cw-fn-margin { display: none; }
}
`;

/** Both sheets, for a page. */
export const PAGE_NOTE_CSS = `.cw-fn-page {${NOTE_CSS}${PAGE_CSS}}
.cw-fn-sources > summary { cursor: pointer; }
`;
