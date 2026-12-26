import { FRONT_MATTER_LANGUAGE } from '@claude-workspaces/core/doc-metadata';
import { MATH_DISPLAY_LANGUAGE, mathDisplayTex } from '@claude-workspaces/core/prose-math';
import { InputRule, type NodeViewRendererProps } from '@tiptap/core';
import CodeBlock from '@tiptap/extension-code-block';
import { TextSelection } from '@tiptap/pm/state';
import { CHOICE_LANGUAGE, choiceNodeView } from './choice-block.ts';
import { renderTex } from './math-katex.ts';
import { keepEditedViews } from './mdx-edited-views.ts';
import { MDX_FLOW_LANGUAGE, mdxFlowNodeView, mdxReadOnly } from './mdx-flow-block.ts';

/**
 * CodeBlock override that renders a Mermaid diagram above the source
 * for code blocks with `language = "mermaid"`. Everything else behaves
 * like the standard CodeBlock. The schema is unchanged — still stored
 * as `codeBlock` with a `language` attribute, so round-tripping to the
 * .md file on disk as ` ```mermaid … ``` ` works out of the box.
 *
 * Mermaid.js is loaded lazily on the first mermaid block we see so the
 * library (~1.5 MB) doesn't bloat the initial bundle for docs without
 * diagrams. Subsequent edits re-render with a 400ms debounce.
 *
 * A `$$` display equation is a code block too (language
 * `MATH_DISPLAY_LANGUAGE`, its text the exact source lines, fences included —
 * `core/prose-math.ts`), and it behaves the way a diagram does: KaTeX draws it
 * at rest, and the caret inside it opens the source.
 */

type MermaidModule = {
  default: {
    initialize: (o: unknown) => void;
    render: (id: string, src: string) => Promise<{ svg: string }>;
  };
};

let mermaidPromise: Promise<MermaidModule> | null = null;
function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => {
      // startOnLoad=false: we drive rendering manually per block.
      // securityLevel=strict: the diagram is document text an agent or a
      // collaborator wrote, rendered on the board's own origin. Loose keeps
      // `click … href "javascript:…"` links and on* attributes in the SVG;
      // strict sanitizes the output. `style`/`classDef` still apply.
      // mermaid-strict-browser.test.ts clicks both kinds of payload.
      m.default.initialize({
        startOnLoad: false,
        theme: 'neutral',
        securityLevel: 'strict',
        fontFamily: 'inherit',
      });
      return m as unknown as MermaidModule;
    });
    // A failed chunk fetch (offline, or a chunk a deploy removed) is retried
    // by the next render rather than remembered for the life of the tab.
    mermaidPromise.catch(() => {
      mermaidPromise = null;
    });
  }
  return mermaidPromise;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[c] ?? c;
  });
}

export const MermaidCodeBlock = CodeBlock.extend({
  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), mdxReadOnly(), keepEditedViews(this.editor)];
  },
  addInputRules() {
    // `$$` and a space on an empty line opens a display equation with the
    // caret on its blank middle line.
    const type = this.type;
    const mathBlock = new InputRule({
      find: /^\$\$\s$/,
      handler: ({ state, range }) => {
        const $from = state.doc.resolve(range.from);
        if ($from.parent.type.name !== 'paragraph' || $from.parent.textContent !== '$$')
          return null;
        const at = $from.before();
        const node = type.create(
          { language: MATH_DISPLAY_LANGUAGE },
          state.schema.text('$$\n\n$$'),
        );
        state.tr.replaceWith(at, $from.after(), node);
        state.tr.setSelection(TextSelection.create(state.tr.doc, at + 4));
        return undefined;
      },
    });
    return [...(this.parent?.() ?? []), mathBlock];
  },
  addNodeView() {
    return ({ node: initial, editor, getPos }: NodeViewRendererProps) => {
      // An `.mdx` component has a view of its own (mdx-flow-block.ts).
      if (initial.attrs.language === MDX_FLOW_LANGUAGE)
        return mdxFlowNodeView(initial, editor, getPos);
      // So does a ```choice block (choice-block.ts).
      if (initial.attrs.language === CHOICE_LANGUAGE)
        return choiceNodeView(initial, editor, getPos);
      let node = initial;

      const wrapper = document.createElement('div');
      wrapper.className = 'cm-codeblock';
      // A file's front matter: the metadata form hides it when a schema
      // governs the doc (doc/doc-metadata.ts).
      if (initial.attrs.language === FRONT_MATTER_LANGUAGE) wrapper.classList.add('cm-frontmatter');

      // Rendered diagram — only visible for mermaid blocks.
      const rendered = document.createElement('div');
      rendered.className = 'cm-diagram';
      rendered.setAttribute('contenteditable', 'false');
      wrapper.appendChild(rendered);

      // Source <pre><code> — Tiptap puts the editable text here.
      const pre = document.createElement('pre');
      pre.className = 'cm-source';
      const code = document.createElement('code');
      const lang = (node.attrs.language as string | null) ?? '';
      if (lang) code.className = `language-${lang}`;
      pre.appendChild(code);
      wrapper.appendChild(pre);

      // Click the diagram to drop the cursor inside the code block — CSS
      // then reveals the source for editing. Click outside to collapse.
      rendered.addEventListener('click', () => {
        const pos = typeof getPos === 'function' ? getPos() : null;
        if (typeof pos !== 'number') return;
        editor
          .chain()
          .focus()
          .setTextSelection(pos + 1)
          .run();
      });

      let lastSource = '';
      let pending: ReturnType<typeof setTimeout> | null = null;

      const scheduleRender = () => {
        const language = (node.attrs.language as string | null) ?? '';
        const isMermaid = language === 'mermaid';
        const isMath = language === MATH_DISPLAY_LANGUAGE;
        wrapper.classList.toggle('is-mermaid', isMermaid);
        wrapper.classList.toggle('is-math', isMath);
        rendered.className = isMath ? 'cm-math-display' : 'cm-diagram';
        if (!isMermaid && !isMath) {
          rendered.style.display = 'none';
          return;
        }
        rendered.style.display = '';
        const source = node.textContent;
        if (source === lastSource) return;
        lastSource = source;
        if (isMath) {
          renderTex(rendered, mathDisplayTex(source), true);
          return;
        }

        if (!source.trim()) {
          rendered.innerHTML = '';
          return;
        }

        if (pending) clearTimeout(pending);
        pending = setTimeout(async () => {
          try {
            const mermaid = (await loadMermaid()).default;
            const id = `mermaid-${Math.random().toString(36).slice(2, 9)}`;
            const { svg } = await mermaid.render(id, source);
            rendered.innerHTML = svg;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            rendered.innerHTML = `<div class="cm-diagram-error">Mermaid error: ${escapeHtml(msg)}</div>`;
          }
        }, 400);
      };

      const updateEditingClass = () => {
        const pos = typeof getPos === 'function' ? getPos() : null;
        if (typeof pos !== 'number') {
          wrapper.classList.remove('is-editing');
          return;
        }
        const { from, to } = editor.state.selection;
        const start = pos;
        const end = pos + node.nodeSize;
        const inside = from >= start && to <= end;
        wrapper.classList.toggle('is-editing', inside);
      };

      editor.on('selectionUpdate', updateEditingClass);
      scheduleRender();
      updateEditingClass();

      return {
        dom: wrapper,
        contentDOM: code,
        update(newNode) {
          if (newNode.type !== node.type) return false;
          if (newNode.attrs.language === MDX_FLOW_LANGUAGE) return false;
          if (newNode.attrs.language === CHOICE_LANGUAGE) return false;
          node = newNode;
          // Keep the language class in sync if the block's language attr changed.
          const newLang = (newNode.attrs.language as string | null) ?? '';
          code.className = newLang ? `language-${newLang}` : '';
          wrapper.classList.toggle('cm-frontmatter', newLang === FRONT_MATTER_LANGUAGE);
          scheduleRender();
          updateEditingClass();
          return true;
        },
        // Every SVG we inject into `rendered` is a DOM mutation OUTSIDE
        // the contentDOM (which is `code`). Without this, prosemirror
        // observes the mutation, re-dispatches update(), destroys the
        // NodeView, recreates it — and the loop runs forever at ~30Hz.
        ignoreMutation(mutation) {
          const target = mutation.target as Node;
          if (code === target) return false;
          if (code.contains(target)) return false;
          return true;
        },
        destroy() {
          if (pending) clearTimeout(pending);
          editor.off('selectionUpdate', updateEditingClass);
        },
      };
    };
  },
});
