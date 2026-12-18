/**
 * What every registered feature may read — the shared vocabulary of the
 * family list in `features.ts`, kept beside it the way
 * `task-routes-context.ts` sits beside the task routes.
 *
 * Long-lived values only; the request arrives per call as a
 * `FeatureRequest` (`feature-module.ts`). A new family that needs something
 * not named here adds it here, and `createServer` supplies it once — the one
 * edit to `server.ts` a family can need, and only when this server has never
 * handed that value to any family before.
 */
import type { ProxyLink } from '../git-push/proxy-link.ts';
import type { Identities } from '../identities.ts';
import type { LandingPart } from '../landing-changes.ts';
import type { ServerOptions } from '../server-options.ts';
import type { AccessRole } from '../share/board-access.ts';
import type { TaskStore } from '../tasks.ts';

export interface FeatureDeps {
  dataDir: string;
  opts: ServerOptions;
  taskStore: TaskStore;
  /** The fleet address book — people and agents. */
  identities: Identities;
  /** Tell open `/` and `/review` pages that a part of `/` changed. */
  notifyLanding: (part: LandingPart) => void;
  /** The peer address a request arrived from, when Bun knows it. */
  requestAddress: (req: Request) => string | undefined;
  /** The board whose own socket a request arrived on, or null for TCP. */
  boardOfSocket: (req: Request) => string | null;
  /**
   * What a PERSON may do on a board: 'owner' for the owner's identity or an
   * operator address, the membership row's access level (edit, comment or
   * view) for a member's proven address, null for anyone else. Never asked
   * of an agent (`board-membership.ts` `personAccessOn`).
   */
  personAccessOn: (
    workspaceId: string,
    person: { id: string; email?: string },
  ) => AccessRole | null;
  /** The Mac's GitHub proxy, for the boards that have one. */
  gitProxy: ProxyLink;
  /** The key an agent-stream token is checked against. */
  agentTokenKey: () => string;
  /** The server's one key file, from which each protocol derives its own
   *  key under a domain (`auth/signed-token.ts` `tokenKey`). */
  cookieKey: () => string;
  /**
   * Where the server files a notice for the owner, best first: the catch-all
   * board, then live boards by `rankFallbackBoards` (`sharing-notice.ts`).
   */
  ownerNoticeBoards: () => string[];
  /** Whether the server holds this board token for a session opened on a
   *  board's own socket (`connector/board-token-lease.ts`). */
  boardTokenHeld: (tokenId: string) => boolean;
  /** The settings shell under `title`, as `/access` serves it. */
  settingsPage: (title: string) => Response;
  /** An open page's transient stream on `channel` (`sse.ts`). */
  pageStream: (channel: string) => Response;
  /** Tell open pages on `channel` a list is stale (`page-nudges.ts`). */
  nudgePage: (channel: string, event: string) => void;
  /** Whether a board exists and is not retired. */
  isBoardLive: (workspaceId: string) => boolean;
  /** Home's projects in the order it shows them, 1-based rank, without the
   *  retired boards (`cross-review.ts`). `remote` marks one on another server. */
  homeProjects: () => ReadonlyArray<{
    workspaceId: string;
    name: string;
    rank: number;
    remote?: true;
  }>;
  /** Whether a board is marked private: locked never-shareable, or holding
   *  anything local-only. True when that cannot be told. */
  boardIsPrivate: (workspaceId: string) => boolean;
  j: (status: number, body: unknown) => Response;
  safeJson: (req: Request) => Promise<Record<string, unknown> | null>;
}
