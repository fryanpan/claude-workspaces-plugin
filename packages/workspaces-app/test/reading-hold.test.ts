import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MountScope } from '../src/mount-scope.ts';
import { mountReadingHold } from '../src/reading-hold.ts';

/**
 * WHICH BLOCKS THE HOLD IS STILL WATCHING after the doc has been rewritten
 * under it.
 *
 * The hold corrects from two signals: a mutation, and a resize. The resize
 * half is a `ResizeObserver` over the blocks, and its membership is state the
 * module carries across ticks — so a block the editor takes out and puts back
 * is the case where that state can go wrong silently: the correction simply
 * stops arriving for that block, with nothing to see in the DOM.
 *
 * The geometry half of the hold is measured in a real browser, where rects
 * exist (`comments-in-view.test.ts`, five arms at both widths). happy-dom lays
 * nothing out, so what is worth asking here is the part that is not geometry:
 * membership. A recording `ResizeObserver` stands in for the browser's, which
 * is the only way to ask it.
 */

interface FakeObserver {
  watching: () => Element[];
  fire: (targets: Element[]) => void;
}

let observers: FakeObserver[] = [];
let realResizeObserver: typeof ResizeObserver;

beforeEach(() => {
  observers = [];
  realResizeObserver = globalThis.ResizeObserver;
  class Recording {
    private readonly targets = new Set<Element>();
    constructor(private readonly cb: (entries: Array<{ target: Element }>) => void) {
      observers.push({
        watching: () => [...this.targets],
        fire: (targets) => this.cb(targets.map((target) => ({ target }))),
      });
    }
    observe(el: Element): void {
      this.targets.add(el);
    }
    unobserve(el: Element): void {
      this.targets.delete(el);
    }
    disconnect(): void {
      this.targets.clear();
    }
  }
  globalThis.ResizeObserver = Recording as unknown as typeof ResizeObserver;
  document.body.innerHTML = `
    <div id="pane">
      <div id="prose">
        <p id="a">Alpha</p>
        <p id="b">Bravo</p>
      </div>
    </div>`;
});

afterEach(() => {
  globalThis.ResizeObserver = realResizeObserver;
  document.body.innerHTML = '';
});

const pane = () => document.getElementById('pane') as HTMLElement;
const watching = () => observers[0]?.watching().map((el) => el.id) ?? [];

function mount(): MountScope {
  const scope = new MountScope();
  mountReadingHold({ scroller: pane(), scope });
  return scope;
}

describe('the hold watches the blocks a tick rewrites', () => {
  it('watches every block in the pane from the moment it mounts', () => {
    mount();
    expect(watching()).toEqual(['a', 'b']);
  });

  it('re-watches a block the editor took out and put back', async () => {
    mount();
    const prose = document.getElementById('prose') as HTMLElement;
    const b = document.getElementById('b') as HTMLElement;

    // The shape a tick leaves behind: ProseMirror lifts an element out and
    // re-inserts the same node — grouping a topic in place does exactly this.
    // Watched-but-not-observed would leave that block's growth uncorrected
    // for the rest of the meeting.
    b.remove();
    await vi.waitFor(() => expect(watching()).toEqual(['a']));
    prose.append(b);
    await vi.waitFor(() => expect(watching()).toEqual(['a', 'b']));
  });

  it('lets go of a block the tick removed for good', async () => {
    mount();
    const b = document.getElementById('b') as HTMLElement;
    b.remove();
    // A `ResizeObserver` holds its targets: a doc open all meeting would
    // otherwise accumulate every block the transcript ever replaced.
    await vi.waitFor(() => expect(watching()).toEqual(['a']));
  });

  it('watches a block the tick added', async () => {
    mount();
    const prose = document.getElementById('prose') as HTMLElement;
    const note = document.createElement('p');
    note.id = 'note';
    note.textContent = 'Note: the meeting wrote this';
    prose.append(note);
    await vi.waitFor(() => expect(watching()).toEqual(['a', 'b', 'note']));
  });

  it('stops watching anything once the surface is torn down', async () => {
    const scope = mount();
    scope.dispose();
    expect(watching()).toEqual([]);
  });

  it('gives the pane its scroll anchoring back on teardown', () => {
    // The hold opts the scroller out of the browser's own anchoring while it
    // is the one holding the line; a surface that replaces it must not find
    // the opt-out still in force.
    const scope = mount();
    expect(pane().style.overflowAnchor).toBe('none');
    scope.dispose();
    expect(pane().style.overflowAnchor).toBe('');
  });
});

/**
 * WHICH LINE THE HOLD FOLLOWS when the editor reuses elements.
 *
 * A remote update replaces the whole ProseMirror document and the view keeps
 * its DOM by rewriting elements in place: after blocks land above the reader,
 * the `<p>` that showed their line can show another one, on the same pixel.
 * Holding the element held nothing. These cases stand in a layout — each
 * block's top is its `data-y` minus the pane's scroll — because happy-dom
 * lays nothing out; the same thing in a real browser is
 * `comment-focus-remote-edit-browser.test.ts`.
 */
describe('the hold follows the line, not the element showing it', () => {
  const LINE_PX = 50;

  function layout(): void {
    document.body.innerHTML = `<div id="pane"><div id="prose">${['a', 'b', 'c', 'd', 'e', 'f']
      .map((line, i) => `<p data-line="${line}" data-y="${1000 + i * LINE_PX}">${line}</p>`)
      .join('')}</div></div>`;
    const scroller = pane();
    let top = 1000;
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, 500);
    for (const p of Array.from(scroller.querySelectorAll<HTMLElement>('p'))) {
      p.getBoundingClientRect = () => new DOMRect(0, Number(p.dataset.y) - top, 400, LINE_PX);
    }
  }

  /** What the editor does with an insert of two lines above: every element
   *  stays where it was and shows the line two before it. */
  function insertTwoAbove(): void {
    const ps = Array.from(pane().querySelectorAll<HTMLElement>('p'));
    const lines = ['new1', 'new2', ...ps.map((p) => p.dataset.line as string)];
    ps.forEach((p, i) => {
      p.dataset.line = lines[i];
      p.textContent = lines[i] ?? '';
    });
  }

  const byLine = {
    mark: (el: Element) => (el as HTMLElement).dataset.line ?? null,
    find: (mark: unknown) =>
      pane().querySelector(`p[data-line="${String(mark)}"]`) as Element | null,
  };

  it('scrolls by what landed above when the elements were reused', async () => {
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope, locator: byLine });
    insertTwoAbove();
    // Line `a` is now shown two elements down: the reader's words moved 100px.
    await vi.waitFor(() => expect(pane().scrollTop).toBe(1000 + 2 * LINE_PX));
    scope.dispose();
  });

  it('holds nothing without a locator — the element it held did not move', async () => {
    // The control: the same rewrite, held by element as before the locator.
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope });
    insertTwoAbove();
    await new Promise((r) => setTimeout(r, 0));
    expect(pane().scrollTop).toBe(1000);
    scope.dispose();
  });
});

describe('while the reader types, the hold keeps their caret still', () => {
  const LINE_PX = 50;
  /** Where the caret's line is, in document pixels: below the top line. */
  let caretAt = 1300;
  let top = 1000;

  function layout(): void {
    top = 1000;
    caretAt = 1300;
    document.body.innerHTML = `<div id="pane"><div id="prose">${['a', 'b', 'c', 'd', 'e', 'f']
      .map((line, i) => `<p id="${line}" data-y="${1000 + i * LINE_PX}">${line}</p>`)
      .join('')}</div></div>`;
    const scroller = pane();
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, 500);
    for (const p of Array.from(scroller.querySelectorAll<HTMLElement>('p'))) {
      p.getBoundingClientRect = () => new DOMRect(0, Number(p.dataset.y) - top, 400, LINE_PX);
    }
  }
  const caret = () => caretAt - top;

  /** An agent grows a block between the top line and the caret: the top line
   *  stays, the caret goes down. */
  function growBetween(px: number): void {
    caretAt += px;
    const b = document.getElementById('b') as HTMLElement;
    b.textContent = 'b, longer now';
  }

  it('scrolls by what an edit between the top line and the caret moved it', async () => {
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope, workingLine: caret });
    growBetween(77);
    await vi.waitFor(() => expect(pane().scrollTop).toBe(1000 + 77));
    expect(caret()).toBe(300);
    scope.dispose();
  });

  it('holds only the top line without a working line', async () => {
    // The control: the same edit, with nothing telling the hold where the
    // reader types. The top line did not move, so nothing does.
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope });
    growBetween(77);
    await new Promise((r) => setTimeout(r, 0));
    expect(pane().scrollTop).toBe(1000);
    scope.dispose();
  });

  it('does not chase the caret the reader moved, once told', async () => {
    layout();
    const scope = new MountScope();
    const hold = mountReadingHold({ scroller: pane(), scope, workingLine: caret });
    // The reader's own typing wraps the caret onto the next line; the editor
    // tells the hold before the mutation reaches it.
    caretAt += LINE_PX;
    hold.repick();
    (document.getElementById('c') as HTMLElement).textContent = 'c and more words';
    await new Promise((r) => setTimeout(r, 0));
    expect(pane().scrollTop).toBe(1000);
    scope.dispose();
  });

  it('ignores a caret off screen and holds the top line', async () => {
    layout();
    caretAt = 3000;
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope, workingLine: caret });
    growBetween(77);
    await new Promise((r) => setTimeout(r, 0));
    expect(pane().scrollTop).toBe(1000);
    scope.dispose();
  });
});

describe('a change below every line the hold reads is not measured', () => {
  const LINE_PX = 50;
  let top = 1000;
  let measures = 0;

  /** Eight lines; the pane shows the first four from offset 1000. */
  function layout(): void {
    top = 1000;
    measures = 0;
    document.body.innerHTML = `<div id="pane"><div id="prose">${[
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
      'g',
      'h',
    ]
      .map((line, i) => `<p id="${line}" data-y="${1000 + i * LINE_PX}">${line}</p>`)
      .join('')}</div></div>`;
    const scroller = pane();
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    scroller.getBoundingClientRect = () => {
      measures++;
      return new DOMRect(0, 0, 400, 200);
    };
    for (const p of Array.from(scroller.querySelectorAll<HTMLElement>('p'))) {
      p.getBoundingClientRect = () => {
        measures++;
        return new DOMRect(0, Number(p.dataset.y) - top, 400, LINE_PX);
      };
    }
  }
  const line = (id: string) => document.getElementById(id) as HTMLElement;

  it('takes no measure for an agent writing under the held lines', async () => {
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope });
    measures = 0;
    line('g').textContent = 'g, an agent wrote here';
    const added = document.createElement('p');
    added.textContent = 'a new line at the foot';
    line('prose').append(added);
    await new Promise((r) => setTimeout(r, 0));
    expect(measures).toBe(0);
    expect(pane().scrollTop).toBe(1000);
    scope.dispose();
  });

  it('still measures, and corrects, a change above the held line', async () => {
    // The control: the same kind of write, landing before the reader's line.
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope });
    measures = 0;
    for (const p of Array.from(pane().querySelectorAll<HTMLElement>('p'))) {
      p.dataset.y = String(Number(p.dataset.y) + 40);
    }
    line('prose').prepend(document.createElement('p'));
    await vi.waitFor(() => expect(pane().scrollTop).toBe(1040));
    expect(measures).toBeGreaterThan(0);
    scope.dispose();
  });

  it('measures a change between the held lines and the working line', async () => {
    // The working line is below the held lines here: a change after the held
    // lines can still move it, so it is not skipped.
    layout();
    let caretAt = 1150;
    const scope = new MountScope();
    mountReadingHold({
      scroller: pane(),
      scope,
      workingLine: () => caretAt - top,
      workingNode: () => line('f'),
    });
    caretAt += 30;
    line('e').textContent = 'e, longer now';
    await vi.waitFor(() => expect(pane().scrollTop).toBe(1030));
    scope.dispose();
  });

  it('takes no measure for a block resizing under the held lines', () => {
    // An image loading below the reader resizes a block with the DOM
    // untouched: the resize half must skip it the same way.
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope });
    measures = 0;
    observers[0]?.fire([line('g')]);
    expect(measures).toBe(0);
    // The control: a block above the reader's line resizing is measured.
    observers[0]?.fire([line('a')]);
    expect(measures).toBeGreaterThan(0);
    scope.dispose();
  });

  it('measures every change while the working line cannot be named', async () => {
    layout();
    const scope = new MountScope();
    mountReadingHold({ scroller: pane(), scope, workingLine: () => 1150 - top });
    measures = 0;
    line('g').textContent = 'g, an agent wrote here';
    await vi.waitFor(() => expect(measures).toBeGreaterThan(0));
    scope.dispose();
  });
});
