/**
 * Random changes to a doc's file, and to the doc by another person, while
 * components in it are edited. ProseMirror picks a view for each changed block
 * by looking at blocks near it, so what goes wrong depends on which blocks read
 * alike and where they moved. Picked cases missed that more than once.
 *
 * Each seed is one doc. A failure names its seed and the steps that led there.
 */
import { prose } from '@claude-workspaces/core';
import type { ComponentSource } from '@claude-workspaces/core/mdx-component-runtime';
import { componentBuildsMap, componentInputs } from '@claude-workspaces/core/mdx-components';
import type { Node as PMNode } from '@tiptap/pm/model';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { EditorHandle } from '../src/editor.ts';
import { sourceText, successorOf } from '../src/mdx-component-follow.ts';
import {
  type Mounted,
  docOf,
  hooks,
  md,
  on,
  open,
  page,
  settle,
  useSourcePages,
} from './mdx-component-source-pages.ts';

useSourcePages();

/** The first seed of each batch. Seeds 56 and 103 each found a fault. For a
 *  change to how views are kept, run many more once: seeds 0 to 2399 passed. */
const BATCHES = [40, 90];
const DOCS = 20;
const STEPS = 8;

const PIER_IMPORT = "import Pier from './components/pier.tsx'";
const STORY = '<Story id="ferry">\nnoon barley\n</Story>';
const PIER = '<Pier id="oars">\nnoon barley\n</Pier>';
const fence = (tag: string) => `\`\`\`jsx\n${tag}\n\`\`\``;
const WORDS = ['Rye.', 'Oats.', '---', '![Harborlight](/harborlight.png)', '## Notes'];
const GONE = { ok: false, error: 'this component is no longer in the doc' };
const isTag = (block: string) => /^<(Story|Pier)/.test(block);

/** Numbers from 0 up to 1, the same ones for the same seed. */
function numbers(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One component somebody edits. */
interface Edit {
  mount: Mounted;
  source: ComponentSource;
  /** What they type in, which must stay in the page. */
  box: HTMLInputElement;
  /** Its tag's text in the doc, null once no successor of it is certain. */
  text: Y.XmlText | null;
}

class Doc {
  readonly steps: string[] = [];
  private readonly mine = new Y.Doc();
  /** The server's doc, where the file and the other person's keys land. */
  private readonly server = new Y.Doc();
  private readonly editor: EditorHandle;
  private readonly name: string;
  private readonly cleaned = new Set<Mounted>();
  private readonly removed: Node[] = [];
  private readonly watch: MutationObserver;
  private edits: Edit[] = [];
  private words = 0;

  constructor(
    seed: number,
    private readonly random: () => number,
  ) {
    this.name = `p${seed}`;
    const blocks = [STORY];
    if (random() < 0.7) blocks.push(STORY);
    if (random() < 0.4) blocks.push(PIER);
    while (blocks.length < 7) blocks.splice(this.upTo(blocks.length + 1), 0, this.pick(WORDS));
    const start = docOf(PIER_IMPORT, ...blocks);
    this.steps.push(start);
    prose.getProseFragment(this.server).push(prose.parseMarkdownBlocks(start, { mdx: true }));
    this.build();
    Y.applyUpdate(this.mine, Y.encodeStateAsUpdate(this.server));
    const wire = (from: Y.Doc, to: Y.Doc) =>
      from.on('update', (u: Uint8Array, o: unknown) => {
        if (o !== 'peer') Y.applyUpdate(to, u, 'peer');
      });
    wire(this.mine, this.server);
    wire(this.server, this.mine);
    hooks.onMount = (m) => () => this.cleaned.add(m);
    this.editor = page(this.mine, this.name);
    this.mine.on('beforeObserverCalls', (tr: Y.Transaction) => {
      for (const e of this.edits) if (e.text?._item?.deleted) e.text = successorOf(tr, e.text);
    });
    this.watch = new MutationObserver((all) => this.saw(all));
    this.watch.observe(this.dom, { childList: true, subtree: true });
  }

  private saw(all: MutationRecord[]): void {
    for (const m of all) this.removed.push(...m.removedNodes);
  }
  private get dom(): HTMLElement {
    return this.editor.editor.view.dom as HTMLElement;
  }
  private upTo(n: number): number {
    return Math.floor(this.random() * n);
  }
  private pick<T>(of: readonly T[]): T {
    return of[this.upTo(of.length)] as T;
  }
  private kids(of = this.mine): Y.XmlElement[] {
    return prose.getProseFragment(of).toArray() as Y.XmlElement[];
  }
  private blocks(): string[] {
    return md(this.server)
      .split(/\n\n+/)
      .map((b) => b.trim())
      .filter((b) => b !== '');
  }

  /** File a build for each tag, as the server does. */
  private build(): void {
    const builds = componentBuildsMap(this.server);
    for (const { key } of componentInputs(this.blocks()))
      if (!builds.has(key)) builds.set(key, { hash: 'a'.repeat(32), at: 1 });
  }

  private async rest(): Promise<void> {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  }

  /** Open an edit, or a second one in the other component. */
  private openEdit(): void {
    const free = on(this.name).filter(
      (m) =>
        m.source?.canWrite &&
        m.host.isConnected &&
        !this.edits.some((e) => e.mount.host === m.host),
    );
    if (free.length === 0 || this.edits.length >= (this.steps.length % 3 === 0 ? 2 : 1)) return;
    const mount = this.pick(free);
    const at = [...this.dom.children].indexOf(mount.host.closest('.mdx-block') as Element);
    const box = document.createElement('input');
    mount.host.appendChild(box);
    const source = mount.source as ComponentSource;
    source.setEditing(true);
    box.focus();
    this.edits.push({ mount, source, box, text: this.kids()[at]?.get(0) as Y.XmlText });
    this.steps.push(`edit block ${at}`);
  }

  private changeFile(): void {
    const all = this.blocks();
    const head = all.filter((b) => /^(# |import )/.test(b));
    const body = all.filter((b) => !/^(# |import )/.test(b));
    const tags = body.filter(isTag);
    for (let n = 1 + this.upTo(4); n > 0; n--) {
      const at = this.upTo(body.length);
      const to = this.upTo(body.length + 1);
      const kind = this.random();
      const block = body[at];
      if (kind < 0.35 || block === undefined) {
        const tag = this.pick([STORY, PIER, ...tags, ...tags]);
        body.splice(to, 0, this.pick([...WORDS, ...WORDS, tag, tag, tag, fence(tag), fence(tag)]));
      } else if (kind < 0.6) body.splice(at, 1);
      else if (kind < 0.8) {
        body[at] = /noon|dusk/.test(block)
          ? block.replace(/noon|dusk/, (w) => (w === 'noon' ? 'dusk' : 'noon'))
          : this.pick(WORDS);
      } else {
        body.splice(at, 1);
        body.splice(to, 0, block);
      }
    }
    const next = `${[...head, ...body].join('\n\n')}\n`;
    this.steps.push(`file:\n${next}`);
    const read = prose.readMarkdown(next, { mdx: true });
    this.server.transact(
      () => prose.applyReadMarkdown(prose.getProseFragment(this.server), read),
      'file-watch',
    );
  }

  /** What another person does in the doc's editor. */
  private otherPerson(): void {
    const kids = this.kids(this.server);
    const words = kids.filter((k) => k.nodeName === 'paragraph' && k.get(0) instanceof Y.XmlText);
    const into = this.pick(words);
    if (this.random() < 0.5 && into) {
      this.steps.push(`other types in block ${kids.indexOf(into)}`);
      (into.get(0) as Y.XmlText).insert(0, 'x');
    } else {
      const at = 3 + this.upTo(kids.length - 2);
      this.steps.push(`other adds an empty paragraph at ${at}`);
      prose.getProseFragment(this.server).insert(at, [new Y.XmlElement('paragraph')]);
    }
  }

  private typeIn(e: Edit): void {
    const word = `w${++this.words} `;
    this.steps.push(`type ${word}in the edited tag`);
    const from = e.source.text().indexOf('barley');
    expect(e.source.edit([{ from, to: from, insert: word }])).toEqual({ ok: true });
    expect(md(this.server)).toContain(word);
  }

  /** The page shows the doc: each block once, in order, with its own words. */
  private checkPage(): void {
    const { doc } = this.editor.editor.state;
    const drawn: Array<[Element, PMNode]> = [];
    for (const el of this.dom.children) {
      const { pmViewDesc } = el as unknown as { pmViewDesc?: { node?: PMNode } };
      if (pmViewDesc?.node) drawn.push([el, pmViewDesc.node]);
    }
    expect(drawn.length, 'blocks on the page').toBe(doc.childCount);
    drawn.forEach(([el, node], i) => {
      expect(node.eq(doc.child(i)), `block ${i} shows the doc's`).toBe(true);
      const words = el.classList.contains('mdx-block')
        ? el.querySelector('.mdx-source code')
        : el.tagName === 'P'
          ? el
          : null;
      if (words) expect(words.textContent, `block ${i}`).toBe(doc.child(i).textContent);
    });
    const kids = this.kids();
    expect(doc.childCount - kids.length, 'blocks past the doc’s own').toBeOneOf([0, 1]);
    kids.forEach((k, i) => {
      const text = k.toArray().map((t) => (t instanceof Y.XmlText ? sourceText(t) : ''));
      expect(doc.child(i).textContent, `block ${i} of the doc`).toBe(text.join(''));
    });
    expect(md(this.mine)).toBe(md(this.server));
  }

  private checkEdits(focused: Element | null, swapped: boolean): void {
    this.saw(this.watch.takeRecords());
    for (const e of [...this.edits]) {
      if (e.text) {
        expect(this.cleaned.has(e.mount), 'its cleanup ran').toBe(false);
        expect([e.mount.host.isConnected, e.source.canWrite]).toEqual([true, true]);
        expect(e.source.text()).toBe(sourceText(e.text));
        // Two components that change places cannot both stay where they are.
        if (swapped) continue;
        expect(
          this.removed.some((n) => n.contains(e.box)),
          'taken out of the page',
        ).toBe(false);
        if (focused === e.box) expect(document.activeElement === e.box, 'has the focus').toBe(true);
        continue;
      }
      expect(this.cleaned.has(e.mount), 'its cleanup did not run').toBe(true);
      expect([e.source.canWrite, e.source.saved()]).toEqual([false, false]);
      expect(e.source.edit([{ from: 0, to: 0, insert: 'lost' }])).toEqual(GONE);
      this.edits.splice(this.edits.indexOf(e), 1);
    }
    this.removed.length = 0;
  }

  /** The edits still open, in the order of their blocks. */
  private order(edits: readonly Edit[]): Edit[] {
    const place = new Map(this.kids().map((k, i) => [k, i]));
    const at = (e: Edit) => place.get(e.text?.parent as Y.XmlElement) ?? -1;
    return edits.filter((e) => e.text).sort((a, b) => at(a) - at(b));
  }

  async run(steps: number): Promise<void> {
    const tags = this.blocks().filter(isTag).length;
    await settle(() => on(this.name).length === tags);
    for (let i = 0; i < steps; i++) {
      this.openEdit();
      await this.rest();
      this.saw(this.watch.takeRecords());
      this.removed.length = 0;
      const focused = document.activeElement;
      const was = this.order(this.edits);
      const kind = this.random();
      const typing = this.pick(this.edits);
      if (kind < 0.65) this.changeFile();
      else if (kind < 0.85 || !typing) this.otherPerson();
      else this.typeIn(typing);
      const now = this.order(this.edits);
      const swapped = was.filter((e) => e.text).some((e, k) => e !== now[k]);
      this.build();
      await this.rest();
      this.checkPage();
      this.checkEdits(focused, swapped);
      if (this.random() < 0.5) continue;
      // The next change still draws, in a block no step above touches.
      (this.kids(this.server)[0]?.get(0) as Y.XmlText).insert(0, 'x');
      this.checkPage();
    }
  }

  end(): void {
    this.watch.disconnect();
    for (const f of open.splice(0).reverse()) f();
    document.body.innerHTML = '';
  }
}

describe('random changes around components being edited', () => {
  it.each(BATCHES)(
    'seeds from %i: each edit goes on, or ends and says so',
    async (first) => {
      const failed: string[] = [];
      let steps = 0;
      for (let seed = first; seed < first + DOCS; seed++) {
        const doc = new Doc(seed, numbers(seed));
        try {
          await doc.run(STEPS);
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          failed.push(`seed ${seed}: ${why}\n${doc.steps.join('\n--\n')}`);
        }
        steps += doc.steps.length;
        doc.end();
      }
      console.info(
        `seeds ${first} to ${first + DOCS - 1}: ${steps} steps, ${failed.length} failed`,
      );
      const seeds = failed.map((f) => f.split('\n')[0]).join('\n');
      if (failed.length > 0)
        throw new Error(
          `${failed.length} docs failed\n${seeds}\n\n${failed.slice(0, 2).join('\n\n')}`,
        );
    },
    60_000,
  );
});
