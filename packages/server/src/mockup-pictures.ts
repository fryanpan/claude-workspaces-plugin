/**
 * A large mock's inline pictures, sent after everything a reader needs to
 * comment.
 *
 * A mock is one HTML file, so its screenshots are usually `data:` addresses
 * inside `<img>` tags. The comment controls are the last scripts in the page,
 * so on a phone they waited for every picture: on a 9 Mbps link with a 150 ms
 * round trip, a 2.5 MB mock could be read at once and commented on only after
 * 2.7 s. Here each large picture leaves its tag, an empty picture of the same
 * size holds its place, and its bytes follow our scripts in the same
 * response, in page order. No new request is made, so nothing new has to be
 * allowed, and the mock's file is not changed.
 *
 * ── Which mocks ──
 *
 * By `DOMContentLoaded` the page is the one in the file. Before it, a script
 * could read a stand-in's address, copy its element, or hear its `load`. So a
 * mock is sent as its file has it unless every script in it is one that runs
 * as it is parsed, is written in the page, and uses nothing on the `SEES`
 * list. That leaves out any script from a file, `defer` or `async`, any
 * module, and any that waits for the page to be parsed or loaded, which may
 * be what draws it. The list is read as text, so it refuses more than it has
 * to. It cannot see a property name a script builds as it runs
 * (`el['s' + 'rc']`), or a rule on the address in a stylesheet from elsewhere.
 *
 * Also as written: a mock with a content policy of its own, which could stop
 * the scripts that put the pictures back; one with a template;
 * one the parser gives up on; and one where it does not meet our live script
 * as a script of the page, in no box left open, with markup after it. This is
 * why it reads the page as it will be sent, with our own scripts in it.
 *
 * ── Which pictures ──
 *
 * The `<img src>` tags Bun's HTML parser finds, with base64 in them and a size
 * that can be read from the first bytes. Not one with Exif data, which may
 * turn it. None at all when they come to less than `WORTH_IT` together.
 */
import { PICTURE_ARRIVED, pictureStub } from '@claude-workspaces/core/mock-picture-stub';

/** A smaller picture costs more to move than it holds up. */
const PICTURE_MIN = 2 * 1024;
/** Below this, all of them together arrive in under 60 ms at 9 Mbps. */
const WORTH_IT = 64 * 1024;

const INLINE = /^\s*data:image\/(?:png|jpe?g|gif|webp);base64,([A-Za-z0-9+/= \n\t]+)$/i;
const JAVASCRIPT = /^\s*(?:$|(?:text|application)\/(?:x-)?(?:java|ecma|j|live)script)/i;

/** In a mock's own file, a script we would take for ours and not read. */
export const WEARS_OUR_MARK = /data-feedback-widget|data-cw-live/i;

/** What a script has to use to tell a stand-in from its picture, or to wait
 *  for a moment that comes at another time. */
const SEES = new RegExp(
  [
    /\b(?:src|srcset|currentSrc|complete|decode|naturalWidth|naturalHeight|images|attributes)\b/,
    /drawImage|createImageBitmap|createPattern|tex(?:Sub)?Image2D/,
    // Writing it is fine, and is how most mocks draw.
    /(?:inner|outer)HTML(?!\s*=(?!=))/,
    /getHTML|XMLSerializer|MutationObserver|PerformanceObserver|getEntries/,
    /cloneNode|cloneContents|extractContents|importNode|adoptNode|attachShadow/,
    /getAttribute(?:NS|Names|Node)?\s*\((?!\s*['"])/,
    // More script, which is not here to be read.
    /\b(?:eval|import|script)\b|\bdocument\s*\.\s*(?:write|open)/i,
    /pageshow|requestIdleCallback|\bfonts\b|\.timing\b/,
    // With the body emptied, a picture still arriving would not be put back.
    /replaceChildren|\b(?:body|documentElement)\s*\.\s*(?:innerHTML|textContent|innerText)/,
    /=\s*document\s*\.\s*(?:body|documentElement)\b(?!\s*\.)/,
    /DOMContentLoaded|ready_?state|\bonload\b|\bonerror\b|'load'|"load"|`load`/i,
  ]
    .map((r) => r.source)
    .join('|'),
  'i',
);
/** Text made into a script. Not `function (`, so its case counts. */
const MAKES_SCRIPT = /\bFunction\s*\(/;
const canTell = (js: string): boolean => SEES.test(js) || MAKES_SCRIPT.test(js);
/** A style rule that picks a picture by its address. */
const STYLED_BY_ADDRESS = /\[\s*src\b/i;

/** Markup that has our scripts, or the pictures after them, inside a box the
 *  mock left open. A mock could empty the box before they have run. */
const IN_A_BOX = ['script[data-cw-live]', 'cw-end']
  .map((ours) => `:not(html):not(body) > ${ours}`)
  .join(',');

/** A frame's page, as it is about to be sent, with the mock's large inline
 *  pictures last in it, or as it came. */
export function picturesLast(html: string): string {
  if (html.length < WORTH_IT || !/;base64,/i.test(html)) return html;
  const numbers = new Map<string, number>();
  let moved = 0;
  let leave = false;
  let live = false;
  let ended = false;
  const leaveIf = (yes: boolean): void => {
    leave ||= yes;
  };
  let text = '';
  const whole = (test: (all: string) => boolean) => (chunk: HTMLRewriterTypes.Text) => {
    text += chunk.text;
    if (!chunk.lastInTextNode) return;
    leaveIf(test(text));
    text = '';
  };
  /** Whether the script being read is one of the mock's that runs. */
  let runs = false;
  const itsText = whole(canTell);
  let out: string;
  try {
    out = new HTMLRewriter()
      .on('*', {
        element(el) {
          for (const [name, value] of el.attributes) {
            if (name === 'srcdoc') leaveIf(/script|\son/i.test(value));
            else if (/^on/i.test(name) || /^\s*javascript:/i.test(value.slice(0, 100))) {
              const js = value.replace(/&(?:quot|apos);/g, "'");
              leaveIf(js.includes('&#') || canTell(`${name} ${js}`));
            }
          }
        },
      })
      .on('meta[http-equiv]', {
        element(el) {
          leaveIf(/content-security-policy/i.test(el.getAttribute('http-equiv') ?? ''));
        },
      })
      .on('script', {
        element(el) {
          const ours = el.hasAttribute('data-feedback-widget');
          const type = el.getAttribute('type') ?? '';
          const away = ['src', 'href', 'xlink:href'].some((name) => el.hasAttribute(name));
          runs = !ours && !away && JAVASCRIPT.test(type);
          // Ours has its bytes in it by now, unless there is no build.
          leaveIf(away || (!ours && /^\s*module\s*$/i.test(type)));
          live ||= ours && !away && type === '' && el.hasAttribute('data-cw-live');
        },
        text(chunk) {
          if (runs) itsText(chunk);
        },
      })
      .on(IN_A_BOX, {
        element() {
          leave = true;
        },
      })
      .on('style', { text: whole((all) => STYLED_BY_ADDRESS.test(all)) })
      // The parser may end one where a browser does not, and what is in one is
      // not in the page.
      .on('template', {
        element() {
          leave = true;
        },
      })
      .on('img', {
        element(el) {
          const src = el.getAttribute('src');
          if (!src || src.length < PICTURE_MIN) return;
          const size = pictureSize(src);
          if (!size) return;
          const n = numbers.get(src) ?? numbers.size;
          numbers.set(src, n);
          moved += src.length;
          el.setAttribute('src', pictureStub(n, size.width, size.height));
        },
      })
      // Put at the end to see that what follows the page is read as markup.
      .on('cw-end', {
        element(el) {
          ended = true;
          el.remove();
        },
      })
      .transform(`${html}<cw-end></cw-end>`);
  } catch {
    return html;
  }
  if (leave || !live || !ended || moved < WORTH_IT) return html;
  for (const [src, n] of numbers) {
    out += `<script data-feedback-widget>${PICTURE_ARRIVED}(${n},${JSON.stringify(src)})</script>`;
  }
  return out;
}

interface Size {
  width: number;
  height: number;
}

/** How much of most pictures is decoded to find the size. */
const HEAD_CHARS = 64 * 1024;

/** An inline picture's own size in pixels, or null when it is not one this
 *  reads, or may be drawn turned. */
function pictureSize(src: string): Size | null {
  const base64 = INLINE.exec(src)?.[1];
  if (!base64) return null;
  // Whole for a PNG, which may say it is turned after its picture.
  const head = /^\s*data:image\/png/i.test(src) ? base64 : base64.slice(0, HEAD_CHARS);
  const b = Buffer.from(head, 'base64');
  const size = b.length < 30 ? null : (png(b) ?? gif(b) ?? webp(b) ?? jpeg(b));
  return size && size.width > 0 && size.height > 0 ? size : null;
}

const word = (b: Buffer, at: number, n = 4): string => b.toString('latin1', at, at + n);

function png(b: Buffer): Size | null {
  if (word(b, 1, 3) !== 'PNG' || b.includes('eXIf')) return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function gif(b: Buffer): Size | null {
  return word(b, 0, 3) === 'GIF' ? { width: b.readUInt16LE(6), height: b.readUInt16LE(8) } : null;
}

function webp(b: Buffer): Size | null {
  if (word(b, 0) !== 'RIFF' || word(b, 8) !== 'WEBP') return null;
  const kind = word(b, 12);
  if (kind === 'VP8 ') {
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (kind === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  const EXIF = 0x08;
  if (kind !== 'VP8X' || ((b[20] ?? 0) & EXIF) !== 0) return null;
  return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
}

/** The first frame header's size, stopping at anything Exif. */
function jpeg(b: Buffer): Size | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1] ?? 0;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xe1 && word(b, at + 4) === 'Exif') return null;
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (frame) return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    at += 2 + b.readUInt16BE(at + 2);
  }
  return null;
}
