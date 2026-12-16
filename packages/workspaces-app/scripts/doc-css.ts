import { NOTE_CSS } from '@claude-workspaces/components/footnote-css';

/** Where `src/doc.css` takes the footnote styles it shares with published
 *  pages. */
const SLOT = '/* @note-css */';

/** The doc page's stylesheet: `src/doc.css` with the shared footnote styles
 *  put in their place, which is before the doc's own footnote rules that
 *  override them. */
export function docCss(source: string): string {
  const parts = source.split(SLOT);
  if (parts.length !== 2) throw new Error(`doc.css names ${SLOT} ${parts.length - 1} times`);
  return parts.join(NOTE_CSS);
}
