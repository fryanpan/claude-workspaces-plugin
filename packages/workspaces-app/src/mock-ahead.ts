/**
 * What a page with links to mocks does ahead of one being opened.
 *
 * On a server whose mocks are framed on a hostname of their own, that
 * hostname needs a connection of its own, two or three round trips before it
 * can answer, and until now it was made only once the mock's page had arrived.
 * So it is made when a finger or a pointer reaches a mock's link. The mock's
 * page leaves the hostname's origin here when it opens
 * (`widget/src/mock-frame-address.ts`); before the first mock nothing is made
 * early. Safari uses the connection for the frame, which then starts about 350
 * ms sooner on a 150 ms round trip. Chrome keeps a cross-site frame's
 * connections apart from a page's own, so there it is of no use.
 *
 * And it notes when the link was followed, because the mock's page cannot see
 * the time before its own clock starts (`core/mock-tap.ts`).
 */
import { frameOriginKept, isMockPath, noteTap } from '@claude-workspaces/core/mock-tap';

/** The mock a link opens on this board, or null for any other link. */
function mockOf(ev: Event): string | null {
  const a = (ev.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]');
  if (!a || a.origin !== a.ownerDocument.location.origin) return null;
  return isMockPath(a.pathname) ? a.pathname : null;
}

/** Call once per page. */
export function readyForMocks(doc: Document): void {
  const keep = (): Storage | null => {
    try {
      return doc.defaultView?.localStorage ?? null;
    } catch {
      return null;
    }
  };
  const connect = (ev: Event): void => {
    const origin = mockOf(ev) === null ? null : frameOriginKept(keep());
    if (origin === null) return;
    // Written again each time: a browser drops a connection left unused.
    doc.head.querySelector('link[data-cw-mock-frame]')?.remove();
    const link = doc.createElement('link');
    link.rel = 'preconnect';
    link.href = origin;
    link.dataset.cwMockFrame = '';
    doc.head.append(link);
  };
  // A touch sends both, a mouse the first on its way to the link. Moving
  // within one link is one arrival.
  let over: string | null = null;
  doc.addEventListener('pointerover', (ev) => {
    const mock = mockOf(ev);
    if (mock !== null && mock !== over) connect(ev);
    over = mock;
  });
  doc.addEventListener('pointerdown', connect);
  doc.addEventListener(
    'click',
    (ev) => {
      const mock = mockOf(ev);
      const store = mock === null ? null : keep();
      if (mock === null || store === null) return;
      try {
        noteTap(store, mock);
      } catch {}
    },
    true,
  );
}
