/**
 * An app's own page, as a frame holds it: the board's frame, or a frame the
 * app put on its own page.
 *
 * The board's frame carries the comment widget, the bridge and the app's
 * voice token. A NESTED frame is a page of the app inside a page of the same
 * app. It carries the bridge, so its own calls reach its own app through the
 * page holding it, and a token to frame further pages of the app; no widget
 * and no voice token, because the page around it has them. It is answered
 * only to a request with this app's nested token (`nested-frame-token.ts`).
 */
import type { AppStateSeed } from '@claude-workspaces/core/app-state';
import type { AppVoiceSeed } from '@claude-workspaces/core/app-voice';
import { EMBED_PARAM } from '@claude-workspaces/core/board-embeds';
import { withPageLive } from './app-page-live/page-stream.ts';
import { withAppStateSeed } from './app-state/seed.ts';
import { withAppVoiceSeed } from './app-voice/seed.ts';
import type { FrameHost } from './frame-host.ts';
import { injectFrameScripts, readAsset } from './mockup-frame-scripts.ts';
import {
  MOCK_FRAME_CSP,
  MOCK_FRAME_PARAM,
  MOCK_FRAME_SANDBOX,
  isMockFrameRequest,
} from './mockup-frame.ts';
import { injectWidget } from './mockup-widget.ts';
import {
  NESTED_PARAM,
  type NestedScope,
  checkNestedToken,
  mintNestedToken,
} from './nested-frame-token.ts';

/** What a frame's page is written from. */
export interface AppFrame {
  page: string;
  url: URL;
  status: number;
  /** The version of `page` (`app-page-live/page-stamp.ts`), or null when it
   *  cannot be told from another. Not asked when nested. */
  seen: () => string | null;
  scope: NestedScope;
  cookieKey: string;
  /** The frame hostname, when the request is on it; null for the opaque frame. */
  frameHost: FrameHost | null;
  widgetDist: string | null;
  markdownAppDist: string | null;
  /** The app's voice token for this reader, or null. Not asked when nested. */
  voiceSeed: () => AppVoiceSeed | null;
  /** The app's shared-state seed for this reader. Not asked when nested. */
  stateSeed: () => AppStateSeed | null;
}

/**
 * Whether this is a nested frame's request: `no` for one that does not say
 * so, `refused` for one whose token is not good for this app and reader.
 */
export function nestedAsk(
  url: URL,
  cookieKey: string,
  scope: NestedScope,
): 'no' | 'yes' | 'refused' {
  const token = url.searchParams.get(NESTED_PARAM);
  if (token === null || !isMockFrameRequest(url)) return 'no';
  return checkNestedToken(cookieKey, token, scope).ok ? 'yes' : 'refused';
}

/** What a nested frame with no good token gets, and nobody may hold it. */
export function nestedRefusal(): Response {
  return new Response('Not found\n', {
    status: 403,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "sandbox; frame-ancestors 'none'",
    },
  });
}

/**
 * A nested request's redirect, still nested: the app never saw the token or
 * the frame flag, so its `Location` carries neither. One that leaves the app
 * is returned as it is, with no token on it.
 */
export function nestedLocation(location: string, url: URL, prefix: string): string {
  let to: URL;
  try {
    to = new URL(location, url);
  } catch {
    return location;
  }
  if (to.origin !== url.origin || !to.pathname.startsWith(prefix)) return location;
  const token = encodeURIComponent(url.searchParams.get(NESTED_PARAM) ?? '');
  const query = `${to.search}${to.search ? '&' : '?'}${MOCK_FRAME_PARAM}=1&${NESTED_PARAM}=${token}`;
  return `${to.pathname}${query}${to.hash}`;
}

/** The app's page for the frame that asked for it. */
export function appFrameResponse(f: AppFrame, nested: boolean): Response {
  let page = f.page;
  if (!nested) {
    page = withAppVoiceSeed(page, f.voiceSeed);
    page = withAppStateSeed(page, f.stateSeed);
    // A doc's board embed (`doc/board-embed-frames.ts`) is read-only, so it
    // gets the app's page without the comment widget's buttons over it.
    if (f.url.searchParams.get(EMBED_PARAM) !== '1') {
      page = injectWidget(page, f.scope.docId, f.scope.workspaceId);
      const seen = readAsset(f.widgetDist, 'app-live.js') === null ? null : f.seen();
      if (seen !== null) page = withPageLive(page, f.url, seen);
    }
  }
  const body = injectFrameScripts(page, f.url, f.widgetDist, f.markdownAppDist, {
    token: mintNestedToken(f.cookieKey, f.scope),
    nested,
  });
  return new Response(body, {
    status: f.status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Not stored: on the frame hostname another app's script might read the
      // copy, and the token in it.
      'cache-control': 'no-store',
      'content-security-policy': nested
        ? // An opaque parent matches no `frame-ancestors` source, so there the
          // token is the whole rule. The page stays sandboxed either way.
          (f.frameHost?.nestedCsp ?? `sandbox ${MOCK_FRAME_SANDBOX}`)
        : (f.frameHost?.frameCsp ?? MOCK_FRAME_CSP),
    },
  });
}
