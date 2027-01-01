import type { HuddleKind } from '@claude-workspaces/core';
import { docJsonUrl } from './doc-path.ts';
import { rememberDocRecord, takeDocRecord } from './doc/doc-record.ts';
import type { DocMeta } from './mount-context.ts';

/**
 * Read a doc's persisted type + paths from /workspaces/<ws>/docs/<id> before a surface
 * mounts.
 *
 * It lives in its own module rather than inside `app.ts` because `app.ts` runs
 * `main()` on import and therefore cannot be exercised by a test at all — which
 * left the one layer that hand-copies wire fields into `DocMeta` with no
 * coverage anywhere. The router's tests inject `fetchMeta`, so a field dropped
 * HERE is invisible to every one of them.
 *
 * Defaults to a boardless `markdown` doc if the meta can't be read: markdown is
 * the safe surface (it never assumes code), and an unknown board is better sent
 * to the machine index than to a guess.
 */
export async function fetchDocMeta(docId: string): Promise<DocMeta> {
  return (await readDocMetaOrNull(docId)) ?? fallbackDocMeta();
}

/** What a doc mounts as when its meta cannot be read: a markdown doc with no source. */
export function fallbackDocMeta(): DocMeta {
  return { docType: 'markdown', sourceUrl: '', workspaceId: '', relPath: '', diffTarget: '' };
}

/** `fetchDocMeta` that says when it could not read: null, where the other
 *  answers the fallback. A cached copy's meta must not be replaced by a guess.
 *  `early` is the record as the page's head asked for it, if it did. */
export async function readDocMetaOrNull(
  docId: string,
  early?: Promise<unknown>,
): Promise<DocMeta | null> {
  try {
    const url = docJsonUrl(docId);
    // An older read's record that no mount took (a superseded navigation, a
    // code doc) must not stand in for this one if this read fails.
    takeDocRecord(url);
    const body = (await early) ?? (await askRecord(url));
    if (!body) return null;
    const data = body as {
      meta?: {
        type?: string;
        sourceUrl?: string;
        workspaceId?: string;
        relPath?: string;
        title?: string;
        diffTarget?: string;
        huddle?: boolean;
        huddleKind?: HuddleKind;
        lastActivityAt?: number;
      };
      // Top-level, NOT under `meta`: `meta.workspaceId` is the GROUPING id of
      // a diff review / folder browse, which is a different thing from the
      // board that holds it. The server resolves one from the other.
      backTo?: { workspaceId?: string; name?: string };
    };
    // The floats read this same record as they mount; handing them this
    // answer is what keeps a doc open to one read (doc/doc-record.ts).
    rememberDocRecord(url, data);
    const t = data.meta?.type;
    const backId = data.backTo?.workspaceId;
    return {
      docType: t === 'code' || t === 'diff' ? t : 'markdown',
      sourceUrl: data.meta?.sourceUrl ?? '',
      workspaceId: data.meta?.workspaceId ?? '',
      relPath: data.meta?.relPath ?? '',
      diffTarget: data.meta?.diffTarget ?? '',
      ...(data.meta?.title ? { title: data.meta.title } : {}),
      // A board with no id is no board: `/workspaces/undefined` is worse than
      // the index. A board with no NAME is still a board — `backLinkFor` falls
      // back to showing the id.
      ...(backId ? { backTo: { workspaceId: backId, name: data.backTo?.name ?? '' } } : {}),
      ...(data.meta?.huddle === true ? { huddle: true } : {}),
      // The crumb's word — "Plan" or "Meeting notes" — comes off this, so a
      // field dropped here silently mislabels every plan doc.
      ...(data.meta?.huddleKind ? { huddleKind: data.meta.huddleKind } : {}),
      // A meeting's heading says when it last changed from this.
      ...(typeof data.meta?.lastActivityAt === 'number'
        ? { lastActivityAt: data.meta.lastActivityAt }
        : {}),
    };
  } catch {
    return null;
  }
}

async function askRecord(url: string): Promise<unknown> {
  const res = await fetch(url);
  return res.ok ? res.json() : null;
}
