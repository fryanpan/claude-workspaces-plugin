/**
 * The Library page module, driven over fakes: one payload (or a sequence of
 * them), a canned answer to the open verb, and the navigations and history
 * entries the page makes. Shared by the suites that drive the page itself.
 *
 * All fixtures synthetic.
 */
import { libraryHref } from '../../src/board/board-url.ts';
import type { LibraryPayload } from '../../src/board/library-model.ts';
import { type LibraryPage, createLibraryPage } from '../../src/board/library-page.ts';
import type { RecentTab } from '../../src/board/library-recent.ts';
import { type FakeStorage, fakeHistory, fakeStorage } from '../boot-harness.ts';

export interface DriveOptions {
  payload?: LibraryPayload | null | (LibraryPayload | null)[];
  /** The first read's answers in order, a lost connection as `'dropped'`. */
  items?: (LibraryPayload | null | 'dropped')[];
  /** Every wait the page asked for before a retry, in ms. */
  waits?: number[];
  openAnswer?: { ok: boolean; status: number; data: Record<string, unknown> | null };
  requestedOpen?: string;
  /** Who is reading; omitted, an anonymous reader who cannot star. */
  viewer?: { id: string; name: string; kind: string };
  toasts?: string[];
  /** The recent-files tab this device last picked; omitted, none stored. */
  recentTab?: RecentTab;
  /** The inner page the address names on arrival. */
  requestedPlace?: { list: string | null; place: string | null; sort?: string | null };
  /** The device's storage, to share one across two page loads. */
  storage?: FakeStorage;
}

export interface Driven {
  page: LibraryPage;
  root: HTMLElement;
  history: ReturnType<typeof fakeHistory>;
  sent: { path: string; method: string; body: unknown }[];
  navigated: string[];
  storage: FakeStorage;
}

export function driveLibrary(
  WS: string,
  PAYLOAD: LibraryPayload,
  NOW: number,
  opts: DriveOptions = {},
): Driven {
  document.body.innerHTML = '<div id="board-library"></div>';
  const root = document.getElementById('board-library') as HTMLElement;
  const history = fakeHistory();
  const sent: Driven['sent'] = [];
  const navigated: string[] = [];
  const storage =
    opts.storage ?? fakeStorage(opts.recentTab ? { 'cw-library-recent-tab': opts.recentTab } : {});
  const page = createLibraryPage({
    root,
    workspaceId: WS,
    boardName: () => 'Kitchen rebuild',
    fetchJson: async <T>() => {
      if (opts.payload === undefined) return PAYLOAD as T;
      if (Array.isArray(opts.payload)) return (opts.payload.shift() ?? null) as T | null;
      return opts.payload as T | null;
    },
    ...(opts.items
      ? {
          fetchItems: async () => opts.items?.shift() ?? null,
          wait: async (ms: number) => {
            opts.waits?.push(ms);
          },
        }
      : {}),
    send: async (path, method, body) => {
      sent.push({ path, method, body });
      return (
        opts.openAnswer ?? {
          ok: true,
          status: 200,
          data: { docId: 'library-x', href: `/workspaces/${WS}/docs/library-x` },
        }
      );
    },
    navigate: (href) => navigated.push(href),
    history,
    here: (list, place, sort) =>
      libraryHref(`https://board.test/workspaces/${WS}/library`, list, place, sort ?? null),
    ...(opts.requestedPlace
      ? { requestedPlace: () => opts.requestedPlace ?? { list: null, place: null } }
      : {}),
    takeRequestedOpen: () => {
      const wanted = opts.requestedOpen ?? null;
      opts.requestedOpen = undefined;
      return wanted;
    },
    now: () => NOW,
    viewer: () => opts.viewer ?? null,
    toast: (msg) => opts.toasts?.push(msg),
    storage,
  });
  return { page, root, history, sent, navigated, storage };
}
