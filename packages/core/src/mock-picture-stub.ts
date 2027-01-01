/**
 * What stands in for a mock's inline picture until its bytes arrive.
 *
 * The server sends a large mock's `data:` pictures after its markup and the
 * comment controls (`server/src/mockup-pictures.ts`), and the page puts each
 * one back where it was (`widget/src/mock-pictures.ts`). In between, the
 * picture's address is this: an empty image of the same size, so nothing on
 * the page moves when the real one lands, naming which picture it is, so a
 * copy the mock's own script makes of the markup is filled as well.
 */

const OPEN = 'data:image/svg+xml,%3C!--cw-picture-';

/** The address that holds picture `n`'s place, `width` by `height`. */
export function pictureStub(n: number, width: number, height: number): string {
  return `${OPEN}${n}--%3E%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%27${width}%27 height=%27${height}%27/%3E`;
}

/** Which picture an address holds the place of, or null for any other. */
export function stubbedPicture(src: string | null): number | null {
  if (!src?.startsWith(OPEN)) return null;
  const n = Number.parseInt(src.slice(OPEN.length), 10);
  return Number.isNaN(n) ? null : n;
}

/** The function the page defines and each picture's script calls: its number
 *  and its real address. */
export const PICTURE_ARRIVED = 'cwPicture';
