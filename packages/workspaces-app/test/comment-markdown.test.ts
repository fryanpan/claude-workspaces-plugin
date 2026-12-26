import { describe, expect, it } from 'vitest';
import { renderCommentMarkdown, renderCommentMarkdownInline } from '../src/comment-markdown.ts';
import { relativeTargetHref } from '../src/link-open.ts';

describe('renderCommentMarkdown', () => {
  it('escapes HTML — no XSS passthrough', () => {
    const out = renderCommentMarkdown('<img src=x onerror=alert(1)><script>alert(2)</script>');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('<script');
    expect(out).toContain('&lt;img');
    expect(out).toContain('&lt;script');
  });

  it('renders bold, italic, code, strike', () => {
    expect(renderCommentMarkdown('**bold**')).toContain('<strong>bold</strong>');
    expect(renderCommentMarkdown('*it*')).toContain('<em>it</em>');
    expect(renderCommentMarkdown('_it_')).toContain('<em>it</em>');
    expect(renderCommentMarkdown('`code`')).toContain('<code>code</code>');
    expect(renderCommentMarkdown('~~s~~')).toContain('<del>s</del>');
  });

  it('renders http/https/mailto links, refuses javascript: urls', () => {
    const a = renderCommentMarkdown('[a](https://x.com/p)');
    expect(a).toContain('<a href="https://x.com/p" target="_blank" rel="noopener noreferrer">');
    expect(a).toContain('>a</a>');
    const js = renderCommentMarkdown('[a](javascript:alert(1))');
    expect(js).not.toContain('<a '); // no anchor created for an unsafe scheme
  });

  it('renders bullet lists', () => {
    const out = renderCommentMarkdown('- one\n- two');
    expect(out).toContain('<ul class="cm-list">');
    expect(out).toContain('<li>one</li>');
    expect(out).toContain('<li>two</li>');
  });

  it('renders a numbered list, keeping a bold lead-in on each item', () => {
    expect(renderCommentMarkdown('1. **Ten.** Matches the table.\n2. **Fifteen.** Room.')).toBe(
      '<ol class="cm-list"><li><strong>Ten.</strong> Matches the table.</li>' +
        '<li><strong>Fifteen.</strong> Room.</li></ol>',
    );
  });

  it('keeps the number a list starts from, and splits a numbered list from a bullet one', () => {
    expect(renderCommentMarkdown('3. three\n4. four\n- dot')).toBe(
      '<ol class="cm-list" start="3"><li>three</li><li>four</li></ol>' +
        '<ul class="cm-list"><li>dot</li></ul>',
    );
  });

  it('keeps inline-code content literal (snake_case is not italicized)', () => {
    expect(renderCommentMarkdown('`estimated_effort_h`')).toContain(
      '<code>estimated_effort_h</code>',
    );
  });

  it('splits blank-line-separated paragraphs and keeps single newlines as <br>', () => {
    const out = renderCommentMarkdown('line1\nline2\n\npara2');
    expect(out).toContain('line1<br>line2');
    expect(out.match(/<p>/g)?.length).toBe(2);
  });

  /* tiptap-markdown serializes a hard line break as backslash-newline, so a
     dictated multi-line comment arrives as "line\" plus a lone "\" line —
     and the backslashes rendered literally. Backslash-newline IS a markdown
     hard break; the renderer absorbs it as one. */
  it('absorbs hard-break backslashes instead of rendering them', () => {
    const out = renderCommentMarkdown('rate at $100\\\n\\\nArgue with me about why');
    expect(out).not.toContain('\\');
    expect(out.match(/<p>/g)?.length).toBe(2); // the doubled break reads as a paragraph
  });

  it('keeps the line break a single backslash-break asked for', () => {
    const out = renderCommentMarkdown('one\\\ntwo');
    expect(out).toContain('one<br>two');
    expect(out).not.toContain('\\');
  });
});

/**
 * A payload battery, kept because this renderer is the ONE place untrusted
 * text reaches `innerHTML` (threads.ts: `body.innerHTML =
 * renderCommentMarkdown(c.text)`), and anyone with a review link can post a
 * comment. Author names go through `textContent` and are not at risk.
 *
 * The assertion is on what the renderer EMITS, not on what the text contains.
 * A first pass at this grepped the output for `onerror=` / `javascript:` and
 * reported ten holes that did not exist — `&lt;img src=x onerror=alert(1)&gt;`
 * is inert text, and a rejected link is left as literal markdown. Checking the
 * emitted markup instead is what makes the result mean anything.
 */
describe('renderCommentMarkdown — XSS payload battery', () => {
  const ALLOWED = new Set(['p', 'br', 'ul', 'li', 'code', 'strong', 'em', 'del', 'a']);

  /** Tags outside the allowlist, inline event handlers, executable hrefs. */
  function findings(out: string): string[] {
    const bad: string[] = [];
    for (const m of out.matchAll(/<(\/?)([a-zA-Z][^\s/>]*)([^>]*)>/g)) {
      const tag = (m[2] ?? '').toLowerCase();
      if (!ALLOWED.has(tag)) bad.push(`tag <${tag}>`);
      if (/\son[a-z]+\s*=/i.test(m[3] ?? '')) bad.push(`handler <${tag}${m[3]}>`);
    }
    for (const m of out.matchAll(/href="([^"]*)"/g)) {
      const v = (m[1] ?? '').toLowerCase().trim();
      if (!/^(https?:|mailto:)/.test(v)) bad.push(`href ${m[1]}`);
    }
    return bad;
  }

  it('has a detector that can actually see a problem', () => {
    // Without this the battery below would pass on a blind detector.
    expect(
      findings('<img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>').length,
    ).toBeGreaterThanOrEqual(2);
    expect(findings('<p><strong>ok</strong></p>')).toEqual([]);
  });

  const PAYLOADS = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg/onload=alert(1)>',
    "<a href='javascript:alert(1)'>x</a>",
    '[click](javascript:alert(1))',
    '[click](JaVaScRiPt:alert(1))',
    `[click](java${String.fromCharCode(9)}script:alert(1))`,
    `[click](java${String.fromCharCode(10)}script:alert(1))`,
    '[click](data:text/html;base64,PHN2Zz4=)',
    '[click](vbscript:msgbox(1))',
    '[x](%6a%61%76%61script:alert(1))',
    '[x](  javascript:alert(1))',
    '[x](jAvAsCrIpT&colon;alert(1))',
    '[`code`](javascript:alert(1))',
    // Attribute-breakout attempts against the href we do emit.
    '[x](http://a" onmouseover="alert(1))',
    '[x](http://a onclick=alert(1))',
    '[x](https://ok.example.com"onmouseover="alert(1))',
    '[x](https://a.example/?q=<script>)',
    // Payloads wrapped in each transform, in case escaping order slips.
    '`<script>alert(1)</script>`',
    '**<img src=x onerror=alert(1)>**',
    '~~<img src=x onerror=alert(1)>~~',
    '- <script>alert(1)</script>',
  ];

  for (const payload of PAYLOADS) {
    it(`neutralises ${JSON.stringify(payload)}`, () => {
      expect(findings(renderCommentMarkdown(payload))).toEqual([]);
    });
  }

  it('still renders the markup it is supposed to', () => {
    // The cheapest way to pass the battery would be to emit nothing at all.
    const out = renderCommentMarkdown('**hi** [a](https://example.com) `c`');
    expect(out).toContain('<strong>hi</strong>');
    expect(out).toContain('href="https://example.com/"');
    expect(out).toContain('<code>c</code>');
  });
});

/**
 * The INLINE renderer feeds innerHTML sinks for USER-SUPPLIED text — the
 * answered record's quoted words in the doc panel (threads.ts) and on the board
 * (board-render.ts). It is escape-first by construction, but that property was
 * unpinned: only the block renderer had a battery, so a refactor that
 * reordered or dropped the escape would have gone green.
 */
describe('renderCommentMarkdownInline — untrusted input', () => {
  const ALLOWED = new Set(['code', 'strong', 'em', 'del', 'a']);

  function findings(out: string): string[] {
    const bad: string[] = [];
    for (const m of out.matchAll(/<(\/?)([a-zA-Z][^\s/>]*)([^>]*)>/g)) {
      const tag = (m[2] ?? '').toLowerCase();
      if (!ALLOWED.has(tag)) bad.push(`tag <${tag}>`);
      if (/\son[a-z]+\s*=/i.test(m[3] ?? '')) bad.push(`handler <${tag}${m[3]}>`);
    }
    for (const m of out.matchAll(/href="([^"]*)"/g)) {
      const v = (m[1] ?? '').toLowerCase().trim();
      if (!/^(https?:|mailto:)/.test(v)) bad.push(`href ${m[1]}`);
    }
    return bad;
  }

  it('escapes a hostile answer to inert text, yielding no element at all', () => {
    const out = renderCommentMarkdownInline('<img src=x onerror=alert(1)>');
    expect(out).toContain('&lt;img');
    // DOM-level: what an innerHTML sink would actually instantiate.
    const holder = document.createElement('span');
    holder.innerHTML = out;
    expect(holder.querySelector('*')).toBeNull();
    expect(holder.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  const PAYLOADS = [
    '<script>alert(1)</script>',
    '<svg/onload=alert(1)>',
    "<a href='javascript:alert(1)'>x</a>",
    '[click](javascript:alert(1))',
    '**<img src=x onerror=alert(1)>**',
    '`<script>alert(1)</script>`',
    '[x](http://a" onmouseover="alert(1))',
  ];
  for (const payload of PAYLOADS) {
    it(`neutralises ${JSON.stringify(payload)}`, () => {
      expect(findings(renderCommentMarkdownInline(payload))).toEqual([]);
    });
  }

  it('still renders the inline markup it is supposed to', () => {
    // The cheapest way to pass the battery is to emit nothing at all.
    const out = renderCommentMarkdownInline('**hi** [a](https://example.com) `c`');
    expect(out).toContain('<strong>hi</strong>');
    expect(out).toContain('href="https://example.com/"');
    expect(out).toContain('<code>c</code>');
  });
});

/**
 * Decision bodies are REQUIRED to be heading-structured — the create API
 * refuses one without `## Question` / `## Stakes` / `## Options` — and the
 * walkthrough is where a person reads them. Without heading support every
 * decision card printed the literal characters `## Question`.
 */
describe('renderCommentMarkdown — headings', () => {
  it('renders an ATX heading as a heading, demoted below the card title', () => {
    const out = renderCommentMarkdown('## Question\nShip it blue or green?');
    expect(out).toContain('<h4 class="cm-h">Question</h4>');
    expect(out).not.toContain('##');
  });

  it('keeps every level distinct and clamps at h6', () => {
    expect(renderCommentMarkdown('# A')).toContain('<h3 class="cm-h">A</h3>');
    expect(renderCommentMarkdown('### A')).toContain('<h5 class="cm-h">A</h5>');
    expect(renderCommentMarkdown('###### A')).toContain('<h6 class="cm-h">A</h6>');
  });

  it('marks up inside a heading, and escapes it', () => {
    expect(renderCommentMarkdown('## **bold** head')).toContain('<strong>bold</strong>');
    expect(renderCommentMarkdown('## <img src=x onerror=alert(1)>')).not.toContain('<img');
  });

  it('leaves a hash that is not a heading alone', () => {
    // No space after the hashes, so it is a tag or an issue number, not a head.
    expect(renderCommentMarkdown('#4 is the one')).toContain('<p>#4 is the one</p>');
    expect(renderCommentMarkdown('a # b')).toContain('<p>a # b</p>');
  });

  it('closes an open list and paragraph before the next heading', () => {
    const out = renderCommentMarkdown('- one\n## Next');
    expect(out).toBe('<ul class="cm-list"><li>one</li></ul><h4 class="cm-h">Next</h4>');
  });
});

describe('renderCommentMarkdown — fenced code', () => {
  it('renders a fenced block as one <pre><code>, escaped, with no prose rules applied inside', () => {
    // An agent's turn note routinely carries a fence; each line used to go
    // through the prose rules, so `# comment` became a heading and `- x` a
    // bullet, with the fence markers left as literal text.
    const out = renderCommentMarkdown(
      'Ran:\n```ts\nfunction retry() {\n  # not python\n  - a dash line\n  a < b && **x**\n}\n```\nDone.',
    );
    expect(out).toBe(
      '<p>Ran:</p><pre class="cm-code"><code>function retry() {\n  # not python\n  - a dash line\n  a &lt; b &amp;&amp; **x**\n}</code></pre><p>Done.</p>',
    );
    expect(out).not.toContain('```');
    expect(out).not.toContain('cm-h');
    expect(out).not.toContain('<strong>');
  });
  it('accepts ~~~ fences and closes an unterminated fence at the end', () => {
    expect(renderCommentMarkdown('~~~\nx\n~~~')).toBe('<pre class="cm-code"><code>x</code></pre>');
    expect(renderCommentMarkdown('```\nx\ny')).toBe('<pre class="cm-code"><code>x\ny</code></pre>');
  });
  it('keeps blank lines inside the block', () => {
    expect(renderCommentMarkdown('```\na\n\n\nb\n```')).toBe(
      '<pre class="cm-code"><code>a\n\n\nb</code></pre>',
    );
  });
});

describe('renderCommentMarkdownInline — hard-break backslashes', () => {
  it('absorbs a backslash-newline as the space it collapses to', () => {
    const out = renderCommentMarkdownInline('one\\\ntwo');
    expect(out).toBe('one two');
  });

  it('renders a pipe table under its dashed rule, cells escaped and marked', () => {
    const out = renderCommentMarkdown(
      'Before\n| Gate | Result |\n|---|:--:|\n| `lint` | **pass** |\n| a \\| b | <b>x</b> |\nAfter',
    );
    expect(out).toContain('<p>Before</p>');
    expect(out).toContain('<thead><tr><th>Gate</th><th>Result</th></tr></thead>');
    expect(out).toContain('<tr><td><code>lint</code></td><td><strong>pass</strong></td></tr>');
    expect(out).toContain('<tr><td>a | b</td><td>&lt;b&gt;x&lt;/b&gt;</td></tr>');
    expect(out).toContain('<p>After</p>');
  });

  it('leaves a line with a pipe and no rule under it as prose', () => {
    expect(renderCommentMarkdown('a | b\nc')).toBe('<p>a | b<br>c</p>');
  });

  it('links a bare http(s) URL by default, so a phone can open it, unless told not to', () => {
    const text = 'see https://github.com/x/y/pull/1. and javascript:alert(1)';
    expect(renderCommentMarkdown(text, { bareLinks: false })).not.toContain('<a ');
    const out = renderCommentMarkdown(text);
    expect(out).toContain(
      '<a href="https://github.com/x/y/pull/1" target="_blank" rel="noopener noreferrer">https://github.com/x/y/pull/1</a>.',
    );
    expect(out.match(/<a /g)).toHaveLength(1);
  });

  it('draws a link whose target a redactor replaced as its words, not as a link to "[url]"', () => {
    // The 8 Nov report: the chat panel opened "No board answers to [url]".
    expect(renderCommentMarkdown('[Open the ask]([url]) now')).toBe('<p>Open the ask now</p>');
    expect(renderCommentMarkdown('[key]([redacted])')).toBe('<p>key</p>');
  });
});

describe('relativeTargetHref — a relative link in a comment goes to the board open route', () => {
  it('sends a relative path on a board page to the open route, naming the doc on a doc page', () => {
    expect(relativeTargetHref('../dir/file.md', '/workspaces/w-harbor')).toBe(
      '/workspaces/w-harbor/open?path=..%2Fdir%2Ffile.md',
    );
    expect(relativeTargetHref('notes/plan.md', '/workspaces/w-harbor/home')).toBe(
      '/workspaces/w-harbor/open?path=notes%2Fplan.md',
    );
    expect(relativeTargetHref('./plan.md', '/workspaces/w-harbor/docs/w-harbor%3Adocs~a.md')).toBe(
      '/workspaces/w-harbor/open?path=.%2Fplan.md&from=w-harbor%3Adocs%7Ea.md',
    );
  });
  it('leaves schemes, root paths, anchors and pages off a board alone', () => {
    expect(relativeTargetHref('https://x.example/a', '/workspaces/w-harbor')).toBeNull();
    expect(relativeTargetHref('mailto:a@b.example', '/workspaces/w-harbor')).toBeNull();
    expect(relativeTargetHref('/workspaces/w-harbor?task=t-1', '/workspaces/w-harbor')).toBeNull();
    expect(relativeTargetHref('#section', '/workspaces/w-harbor')).toBeNull();
    expect(relativeTargetHref('plan.md', '/settings/prompts')).toBeNull();
  });
  it('renders the relative link through the open route of the page it is drawn on', () => {
    window.history.replaceState(null, '', '/workspaces/w-harbor?task=t-1');
    const out = renderCommentMarkdown('[note](../dir/file.md)');
    expect(out).toBe('<p><a href="/workspaces/w-harbor/open?path=..%2Fdir%2Ffile.md">note</a></p>');
  });
});

describe('a link address is never read as emphasis', () => {
  // Board ids are base64url, so `_` and `-` sit side by side: `w--_xK3_P`
  // read `_xK3_` as italics and the href became `w--<em>xK3</em>P`.
  const WS = 'w--_xK_Pq';
  const MOCK = `/workspaces/${WS}/mockups/d-_Rb_tide`;

  it('keeps an explicit link target whole', () => {
    const out = renderCommentMarkdown(`- [the mock](${MOCK})`);
    expect(out).not.toContain('<em>');
    const a = new DOMParser().parseFromString(out, 'text/html').querySelector('a');
    expect(new URL(a?.getAttribute('href') ?? '', 'http://x/').pathname).toBe(MOCK);
  });

  it('keeps a bare URL whole, as text and as address', () => {
    const url = 'https://saltmarsh.example/a_b_c/*x*/~~y~~';
    const out = renderCommentMarkdown(`see ${url} and ${MOCK}`);
    expect(out).not.toMatch(/<em>|<strong>|<del>/);
    const doc = new DOMParser().parseFromString(out, 'text/html');
    const hrefs = [...doc.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([url, MOCK]);
  });

  it('still marks the words around and inside a link label', () => {
    const out = renderCommentMarkdown(`_Alice_ wrote [*the* mock](${MOCK})`);
    expect(out).toContain('<em>Alice</em> wrote');
    expect(out).toContain('><em>the</em> mock</a>');
  });

  it('drops a set-aside marker typed into the comment itself', () => {
    const forged = `${String.fromCharCode(0xe000)}0${String.fromCharCode(0xe001)}`;
    const out = renderCommentMarkdown(`Bob ${forged} [a](https://saltmarsh.example/a_b_c)`);
    expect(out).toBe(
      '<p>Bob 0 <a href="https://saltmarsh.example/a_b_c" target="_blank" rel="noopener noreferrer">a</a></p>',
    );
  });

  it('closes a mark that ends right after a URL', () => {
    const out = renderCommentMarkdown('*see https://saltmarsh.example/tides*');
    expect(out).toContain('<em>see <a href="https://saltmarsh.example/tides"');
  });
});

describe('a backslash before a markdown character', () => {
  it('shows the character and never starts a mark, a link or a block', () => {
    const out = renderCommentMarkdown('\\*a\\* \\[x\\](y) \\`c\\` \\\\\n\\# h\n1\\. x\n\\- y');
    expect(out).toBe('<p>*a* [x](y) `c` \\<br># h<br>1. x<br>- y</p>');
  });
  it('is itself in code, and before any other character', () => {
    expect(renderCommentMarkdown('`a\\*b` \\$HOME \\.md')).toBe(
      '<p><code>a\\*b</code> \\$HOME \\.md</p>',
    );
    expect(renderCommentMarkdown('```\ncurl \\\n  -x\n```')).toBe(
      '<pre class="cm-code"><code>curl \\\n  -x</code></pre>',
    );
  });
  it('is dropped from an address, bare or as a target', () => {
    const out = renderCommentMarkdown(
      'https://saltmarsh.example/\\_a [b](https://saltmarsh.example/\\_c)',
    );
    expect(out).toContain('href="https://saltmarsh.example/_a"');
    expect(out).toContain('href="https://saltmarsh.example/_c"');
  });
  it('keeps a quote mark in an address', () => {
    const out = renderCommentMarkdown("https://saltmarsh.example/Alice's_a");
    expect(out).toContain('href="https://saltmarsh.example/Alice&#39;s_a"');
  });
  it('cannot be forged with the characters that stand in for it', () => {
    const forged = Array.from({ length: 20 }, (_, i) => String.fromCharCode(0xe000 + i)).join('');
    expect(renderCommentMarkdown(`a${forged.slice(0, 17)}b`)).toBe('<p>ab</p>');
  });
});

describe('a mark with a space inside it', () => {
  it('stays the characters written', () => {
    const text = '5 ** 4 ** 3, x ~~ y ~~ z, *a * b, _c_d';
    expect(renderCommentMarkdown(text)).toBe(`<p>${text}</p>`);
  });
});
