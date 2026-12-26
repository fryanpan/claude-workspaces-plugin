import { SPEAKER_TAG_SCHEME } from '@claude-workspaces/core';
import type { AnyExtension } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { Table } from '@tiptap/extension-table';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableRow } from '@tiptap/extension-table-row';
import { Markdown } from 'tiptap-markdown';
import type * as Y from 'yjs';
import { BlockIdentity } from './block-identity.ts';
import { CommentDeleteGuard } from './comment-delete-guard.ts';
import { docAssetsBase, docImageExtension } from './doc-image-src.ts';
import { docImagePaste } from './doc-image-upload.ts';
import { workspaceIdFromPath } from './doc-path.ts';
import { boardEmbedFramesFor } from './doc/board-embed-frames.ts';
import { FootnoteDecorations } from './doc/footnote-decorations.ts';
import { RemoteEditsKeepScroll } from './doc/remote-edit-scroll.ts';
import { isSchemelessHref } from './link-open.ts';
import { ListBehavior } from './list-behavior.ts';
import { ProseStarterKit } from './mark-input-rules.ts';
import { MassDeleteUndo } from './mass-delete-undo.ts';
import { MathInline } from './math-inline.ts';
import { MermaidCodeBlock } from './mermaid-code-block.ts';
import { NotesLinkAffordance, type NotesLinkAffordanceOptions } from './notes-link-affordance.ts';
import { PlanPlaceholder } from './plan-placeholder.ts';
import { SettleWash, type SettleWashOptions } from './settle-wash.ts';
import { SuggestInput } from './suggest-input.ts';
import { CODE_BLOCK_MARKS, SuggestDelete, SuggestInsert } from './suggest-marks.ts';
import { SuggestionChips } from './suggestions/suggestion-chips.ts';
import { TaskLinkChips } from './task-link-chips.ts';
import { ThreadDecorations } from './thread-decorations.ts';
import { YjsObserverGuard } from './yjs-observer-guard.ts';

/**
 * The one extension list behind every editor of the doc's markdown: the doc
 * page's (`editor.ts`) and a component's rich text (`rich-text/`). One list,
 * so an input rule, a shortcut or a block type added for one is in both.
 *
 * `synced` is a doc whose text lives in Yjs. Without it the parts that need
 * that doc are left out: block identity, the suggestion marks and their input
 * mode, collaboration and its two guards, comment decorations and the two
 * delete guards, the note-taker's links, the settle wash, the plan
 * placeholder and the board embeds.
 */
export interface ProseExtensionOpts {
  /** The doc a pasted image is stored beside and a relative image path is
   *  read from. */
  imageDocId?: string;
  synced?: {
    ydoc: Y.Doc;
    fragmentName: string;
    notesLinks?: NotesLinkAffordanceOptions;
    settleWash?: SettleWashOptions;
  };
  extraExtensions?: AnyExtension[];
}

export function proseExtensions(opts: ProseExtensionOpts): AnyExtension[] {
  const { synced } = opts;
  return [
    ProseStarterKit.configure({
      undoRedo: false, // Yjs owns undo/redo, or a component's source does
      codeBlock: false, // replaced by MermaidCodeBlock below
      link: {
        openOnClick: false,
        autolink: true,
        // A speaker tag is a link whose href names a VOICE, not a
        // destination (`speaker:B`, see core/speaker-tags.ts). Tiptap
        // renders an href outside its allow-list as `href=""`, which would
        // erase the label the tag exists to carry — so the scheme is
        // declared here. Clicking one still goes nowhere: `safeLinkHref`
        // refuses it, which is the half that decides what may be opened.
        protocols: [SPEAKER_TAG_SCHEME.replace(':', '')],
        // A relative path is a link to a sibling file, and Tiptap's own
        // pattern blanks some of them (`isSchemelessHref` says which).
        isAllowedUri: (url, ctx) => ctx.defaultValidate(url) || isSchemelessHref(url),
        HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
      },
    }),
    ...(synced
      ? [
          // Block identity (`cwId` / `cwAuthor`) declared on every block type, so
          // y-prosemirror neither strips the server's attributes on the next local
          // edit nor counts them as a difference and re-creates the block. In the
          // BASE list because every prose surface binds to a doc the server also
          // writes; deleting it silently un-does the server-side identity work
          // (packages/core/src/prose-outline.ts).
          BlockIdentity,
        ]
      : []),
    // A code block must admit the suggestion marks, or y-prosemirror deletes
    // any code block a proposal touches — see CODE_BLOCK_MARKS.
    synced ? MermaidCodeBlock.extend({ marks: CODE_BLOCK_MARKS }) : MermaidCodeBlock,
    // Block-level images. The server-side markdown round-trip (packages/core
    // prose.ts) emits/consumes `image` nodes for `![alt](src)` lines; without
    // this extension the schema has no `image` node and sync would drop them.
    // A relative path is fetched from the doc's own folder (doc-image-src.ts).
    docImageExtension(opts.imageDocId ? docAssetsBase(opts.imageDocId) : undefined, synced?.ydoc),
    // A pasted or dropped image file is stored beside the doc first
    // (doc-image-upload.ts); there is nowhere to store it without a doc.
    ...(opts.imageDocId ? [docImagePaste(opts.imageDocId)] : []),
    // `$x_e$` — the `math` mark the server's parser writes, drawn with KaTeX
    // (math-inline.ts). In the base list for the image's reason: without
    // the mark in the schema, sync would drop it and the TeX would lose
    // its dollars on the next write-back.
    MathInline,
    Markdown.configure({
      html: false,
      tightLists: true,
      linkify: true,
      breaks: false,
      transformPastedText: true,
    }),
    // GFM tables. resizable:false keeps the column widths inferred
    // from content — no drag handles competing with the comment pill.
    Table.configure({ resizable: false, HTMLAttributes: { class: 'prose-table' } }),
    TableRow,
    TableHeader,
    TableCell,
    ...(synced
      ? [
          // Suggested-edit marks (Phase 2). Registered in the BASE schema so
          // y-prosemirror never drops an agent-written suggestion from the Yjs
          // doc — see suggest-marks.ts for why this is load-bearing.
          SuggestInsert,
          SuggestDelete,
          // The Suggesting input mode (off until setSuggesting flips it on): in
          // Suggesting, typing/deleting becomes attributed proposals instead of
          // direct edits. Registered in the base list so every prose surface
          // (plain markdown AND the redline lens) gets the same behavior.
          SuggestInput,
          // Mobile "✎ suggestion" chip decoration (commit 5) — same base-schema
          // reasoning as the marks above.
          SuggestionChips,
          Collaboration.configure({
            document: synced.ydoc,
            field: synced.fragmentName,
          }),
          // A dispatch from a Yjs observer must not write a stale doc back over
          // the change being observed — see yjs-observer-guard.ts.
          YjsObserverGuard.configure({ ydoc: synced.ydoc }),
          // A remote edit leaves the page where it is; the reading hold keeps
          // the caret on its pixel (doc/remote-edit-scroll.ts).
          RemoteEditsKeepScroll,
          ThreadDecorations,
          // Delete after a tap on a comment and a select-all does not take the
          // whole doc (comment-delete-guard.ts).
          CommentDeleteGuard,
          // One local edit that removes most of the doc offers an Undo toast
          // (mass-delete-undo.ts).
          MassDeleteUndo,
        ]
      : []),
    // Live status chips beside workspace task links — render-time only,
    // never written into the fragment. In the base list because every
    // prose surface may hold a task link (meeting notes are the driver).
    TaskLinkChips,
    // `^[a note]` in the prose, drawn as a margin note beside the line or a
    // superscript on a phone (doc/footnote-decorations.ts). Render-time
    // only — the note is the literal text and stays that way — and in the
    // base list because a footnote is prose, so any surface may hold one.
    FootnoteDecorations,
    ...(synced
      ? [
          // Accept a suggested link, or take a wrong one back off. Configured or
          // it installs no plugin at all, so it costs the redline and task-body
          // surfaces nothing.
          NotesLinkAffordance.configure(synced.notesLinks ?? {}),
        ]
      : []),
    // Bullet-list ergonomics: Tab-indent for a first/sole list item and
    // auto-join of adjacent same-type lists. Deliberately NOT part of the
    // redline surface (redline-editor.ts builds its own Editor) — adjacent
    // lists are load-bearing there (they carry per-hunk anchors).
    ListBehavior,
    ...(synced
      ? [
          ...(synced.settleWash ? [SettleWash.configure(synced.settleWash)] : []),
          // "Type or say what problem you'd like to solve…" on an unwritten
          // plan doc — render-time only, self-gating on the doc's own meta, so
          // it costs nothing on every other surface.
          PlanPlaceholder.configure({ ydoc: synced.ydoc }),
          // `::sfworks{block="…"}` lines show the board app's live frame under
          // them, and `::html{src="…"}` lines a page from the doc's own folder —
          // render-time only, on a page under a board; elsewhere it installs
          // nothing (doc/board-embed-frames.ts).
          boardEmbedFramesFor(workspaceIdFromPath(location.pathname), opts.imageDocId),
        ]
      : []),
    ...(opts.extraExtensions ?? []),
  ];
}
