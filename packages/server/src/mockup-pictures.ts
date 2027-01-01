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
 * ── What a mock's own script can notice ──
 *
 * By `DOMContentLoaded` every picture is back. A script that runs before it
 * reads the stand-in's address in `src`; the size (`naturalWidth`) is right.
 * The picture's `load` event fires for the stand-in and again for the real
 * one. An `<img>` or `<image>` the script copied into the page is filled
 * (`widget/src/mock-pictures.ts`). An address it read then and put anywhere
 * else stays the stand-in's, which draws nothing: a `new Image()` kept off the
 * page, a CSS background, a link, a shadow root.
 *
 * ── What is left where it was ──
 *
 * A picture whose size cannot be read from its first bytes, or that carries
 * Exif data, which may turn it; anything that is not base64 in an `<img src>`
 * or an SVG `<image href>`, so a stylesheet's pictures and those a script
 * builds; every picture of a mock with a content policy of its own, which
 * could stop the scripts that put them back, or with an inline script that
 * takes a picture's pixels (`drawImage` and its like), which would take the
 * stand-in's; and all of them when they come to
 * less than `WORTH_IT` together.
 */
import { PICTURE_ARRIVED, pictureStub } from '@claude-workspaces/core/mock-picture-stub';

/** A smaller picture costs more to move than it holds up. */
const PICTURE_MIN = 2 * 1024;
/** Below this, all of them together arrive in under 60 ms at 9 Mbps. */
const WORTH_IT = Number.POSITIVE_INFINITY;

/** A span whose tags are text or inert, whole, or one tag with its quoted
 *  values, so a tag written inside either is never taken for one. */
const SPAN =
  /<!--[\s\S]*?(?:-->|$)|<(script|style|template|textarea|title|noscript|xmp|iframe)(?=[\s/>])[\s\S]*?(?:<\/\1\s*>|$)|<([a-z][^\s/>]*)(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
/** The tags that draw a picture, and where each keeps its address. */
const ADDRESSES: Record<string, string[] | undefined> = {
  img: ['src'],
  image: ['href', 'xlink:href'],
};
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
const INLINE = /^\s*data:image\/(?:png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const OWN_POLICY = /<meta\b[^>]*content-security-policy/i;
/** A mock that carries the live script itself places it where it likes. */
const OWN_LIVE = /mockup-live\.js/i;
/** A script that takes a picture's pixels, which it may do once. */
const TAKES_PIXELS = /drawImage|createImageBitmap|createPattern|texImage2D|\.decode\(/;

const BODY_CLOSE = /<\/body\s*>(?![\s\S]*<\/body\s*>)/i;

export interface LatePictures {
  /** The mock's markup with the stand-ins in it. */
  html: string;
  /** The scripts that put the pictures back, for `injectPictures`. */
  tail: string;
}

/** `html` with its large inline pictures taken out, or as it came. */
export function takePictures(html: string): LatePictures {
  const asIs = { html, tail: '' };
  if (OWN_POLICY.test(html) || OWN_LIVE.test(html) || TAKES_PIXELS.test(html)) return asIs;
  const numbers = new Map<string, number>();
  let moved = 0;
  const out = html.replace(SPAN, (span: string, _raw: unknown, tag: string | undefined) => {
    const names = ADDRESSES[tag?.toLowerCase() ?? ''];
    const at = names && addressIn(span, names);
    if (!at || at.value.length < PICTURE_MIN) return span;
    const size = pictureSize(at.value);
    if (!size) return span;
    let n = numbers.get(at.value);
    if (n === undefined) {
      n = numbers.size;
      numbers.set(at.value, n);
    }
    moved += at.value.length;
    return `${span.slice(0, at.from)}"${pictureStub(n, size.width, size.height)}"${span.slice(at.to)}`;
  });
  if (moved < WORTH_IT) return asIs;
  const tail = [...numbers]
    .map(
      ([src, n]) =>
        `<script data-feedback-widget>${PICTURE_ARRIVED}(${n},${JSON.stringify(src)})</script>`,
    )
    .join('');
  return { html: out, tail };
}

/** `html` with the pictures' scripts last in its body. */
export function injectPictures(html: string, tail: string): string {
  if (tail === '') return html;
  return BODY_CLOSE.test(html)
    ? html.replace(BODY_CLOSE, (close) => `${tail}${close}`)
    : `${html}${tail}`;
}

/** The first of `names` on the tag, and where its value sits, quotes included. */
function addressIn(
  tag: string,
  names: string[],
): { value: string; from: number; to: number } | null {
  for (const m of tag.matchAll(ATTR)) {
    if (!names.includes(m[1]?.toLowerCase() ?? '')) continue;
    const value = m[2] ?? m[3] ?? m[4];
    if (value === undefined) return null;
    const to = m.index + m[0].length;
    return { value, from: to - value.length - (m[4] === undefined ? 2 : 0), to };
  }
  return null;
}

interface Size {
  width: number;
  height: number;
}

/** How much of a picture is decoded to find its size. */
const HEAD_CHARS = 64 * 1024;

/** An inline picture's own size in pixels, or null when it is not one this
 *  reads, or may be drawn turned. */
function pictureSize(src: string): Size | null {
  const base64 = INLINE.exec(src)?.[1];
  if (!base64) return null;
  const b = Buffer.from(base64.slice(0, HEAD_CHARS), 'base64');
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
