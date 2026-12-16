/**
 * A board's project, as two answers read it: where its meetings file, and
 * what its project has mounted. Both resolve the project the same way — the
 * repo most of the board's own docs sit in — so they cannot name different
 * projects for the same board.
 *
 * Lifted verbatim out of `createServer`, which composes it.
 */
import { type AttachMountsBrief, attachMountsBrief } from './attach-mounts.ts';
import type { DocStore } from './doc-store.ts';
import { projectRepoKey } from './library.ts';
import { isLoopbackAddress } from './middleware/host-guard.ts';
import type { MountStore } from './mount-store.ts';
import type { TaskStore } from './tasks.ts';

export interface BoardProjectContext {
  taskStore: TaskStore;
  docStore: DocStore;
  mountStore: MountStore;
  /** The request's peer address; read only during a request. */
  requestAddress: (req: Request) => string | undefined;
}

export function createBoardProject(ctx: BoardProjectContext) {
  const { taskStore, docStore, mountStore, requestAddress } = ctx;
  /**
   * Where a board's meetings file: its project, and what that project chose.
   *
   * The project is read the same way the Library reads it — the repo holding
   * most of this board's own docs — rather than stored beside the board,
   * because a board has no repo field and a second answer to "which project
   * is this" is a second answer that can drift from the first.
   */
  const meetingHomeFor = (
    workspaceId: string,
  ): ({ repoKey: string } & NonNullable<ReturnType<MountStore['meetingHome']>>) | null => {
    const board = taskStore.getWorkspace(workspaceId);
    if (!board) return null;
    const ids = new Set(board.docIds);
    const repoKey = projectRepoKey(
      docStore.list().filter((m) => ids.has(m.docId)),
      (docId) => docStore.repos.primaryKeyFor(docId),
    );
    if (!repoKey) return null;
    const home = mountStore.meetingHome(repoKey);
    return home ? { repoKey, ...home } : null;
  };

  /**
   * What a board's project has mounted, for the attach answer.
   *
   * The project is resolved exactly as `meetingHomeFor` above resolves it —
   * the repo most of the board's own docs sit in — so the two answers cannot
   * name different projects for the same board.
   */
  const mountsBriefFor = (workspaceId: string, req: Request): AttachMountsBrief => {
    const board = taskStore.getWorkspace(workspaceId);
    const ids = new Set(board?.docIds ?? []);
    const repoKey = board
      ? projectRepoKey(
          docStore.list().filter((m) => ids.has(m.docId)),
          (docId) => docStore.repos.primaryKeyFor(docId),
        )
      : null;
    if (!repoKey) return attachMountsBrief({ repoKey: null, folders: [], mayNameFolders: true });
    // A local-only project's file NAMES stop at the edge with its bytes.
    const onBox = !req.headers.has('cf-ray') && isLoopbackAddress(requestAddress(req) ?? undefined);
    return attachMountsBrief({
      repoKey,
      folders: mountStore.registry.liveMounts(repoKey).map((m) => m.relPath),
      mayNameFolders: onBox || mountStore.privacyOf(repoKey) !== 'local-only',
    });
  };
  return { meetingHomeFor, mountsBriefFor };
}
