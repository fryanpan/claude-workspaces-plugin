/**
 * Opens an item another server holds on Home itself.
 *
 * The server puts `data-remote-item` on each such row (`landing-remote.ts`,
 * `landing-goals.ts`). A plain press opens the card (`reviews/remote-item.ts`)
 * from what this server already holds. The row's own link still works for a
 * new tab, and when the card's chunk cannot be loaded.
 *
 * The card and its stylesheets are fetched as soon as the page lists a row,
 * so the press has nothing left to wait for.
 */
import { BOARDS_REDRAWN } from './landing-live.ts';

const ROW = '[data-remote-item]';
type CardModule = typeof import('./reviews/remote-item.ts');

export function startRemoteItems(
  load: () => Promise<CardModule> = () => import('./reviews/remote-item.ts'),
): () => void {
  let card: Promise<CardModule> | null = null;
  const ready = (): Promise<CardModule> => {
    card ??= load().catch((err: unknown) => {
      card = null;
      throw err;
    });
    return card;
  };
  const warm = (): void => {
    if (card || !document.querySelector(ROW)) return;
    ready().then(
      (m) => m.preloadStyles(),
      () => {},
    );
  };
  const onClick = (ev: MouseEvent): void => {
    if (ev.defaultPrevented || ev.button !== 0) return;
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const row = (ev.target as Element | null)?.closest?.<HTMLElement>(ROW);
    const key = row?.dataset.remoteItem;
    if (!row || !key) return;
    ev.preventDefault();
    const href = row.getAttribute('href');
    void ready()
      .then((m) => m.openRemoteItem(key))
      .catch(() => false)
      .then((opened) => {
        if (!opened && href) location.assign(href);
      });
  };
  // A redraw can bring the first such row, and is when an open card's item
  // may have changed.
  const onRedrawn = (): void => {
    warm();
    void card?.then((m) => m.rereadOpenItem()).catch(() => {});
  };
  document.addEventListener('click', onClick);
  document.addEventListener(BOARDS_REDRAWN, onRedrawn);
  warm();
  return () => {
    document.removeEventListener('click', onClick);
    document.removeEventListener(BOARDS_REDRAWN, onRedrawn);
  };
}
