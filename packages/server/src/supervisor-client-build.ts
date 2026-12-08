import {
  type ClientRelease,
  type ClientSources,
  type PreparedClient,
  currentClientRelease,
  missingBundleFile,
  prepareClientRelease,
  readReleaseProvenance,
  recordPublishAttempt,
} from './client-release.ts';
/**
 * The client step of a prod boot: build both bundles and publish them, unless
 * the live release was already built from this exact source.
 *
 * Every boot used to rebuild both bundles. On a warm machine that costs 1–2s,
 * so nobody minded. On 8 December, with the Mac heavily loaded, each build
 * took 296–450s, and the watchdog restarted the server four times; each new
 * supervisor threw away the release the last one had just published and built
 * it again from scratch. A restart had made the load worse each time.
 *
 * A published release records the `sourceRef` it was built from
 * (`client-release.ts`), so the check is a string comparison. The release is
 * reused only when all of these hold:
 *
 *   - `git describe` answered, so there is a source ref at all;
 *   - the ref carries no `-dirty`, so nothing the build reads was modified
 *     (`deploy-source.ts` decides that, and an unreadable tree is dirty);
 *   - the live release says it was built from that same ref;
 *   - every file a complete release must hold is still there.
 *
 * Anything else builds, exactly as before. `CW_CLIENT_REBUILD=1` forces a
 * build for an operator who distrusts the cache.
 *
 * What it cannot see: an untracked source file (the dirty check skips
 * untracked files, as `git describe --dirty` does) and a new bun binary with
 * the same lockfile. Prod's checkout holds neither in normal use, and the
 * force flag covers the day it does.
 */
import type { DeploySource } from './deploy-source.ts';

/** Why the live release can or cannot stand in for a build. */
export type ReuseVerdict =
  | { reuse: true; release: ClientRelease; sourceRef: string }
  | { reuse: false; reason: string };

export function reusableClientRelease(opts: {
  root: string;
  deploySource: DeploySource | null;
  force?: boolean;
}): ReuseVerdict {
  if (opts.force) return { reuse: false, reason: 'a rebuild was forced' };
  const ref = opts.deploySource?.sourceRef;
  if (!ref) return { reuse: false, reason: 'the deploy source has no ref' };
  if (ref.endsWith('-dirty')) return { reuse: false, reason: `the deploy source is ${ref}` };
  const release = currentClientRelease(opts.root);
  if (!release) return { reuse: false, reason: 'no release is live' };
  const built = readReleaseProvenance(release.releaseDir)?.sourceRef;
  if (built !== ref) {
    return { reuse: false, reason: `the live release was built from ${built ?? 'an unknown ref'}` };
  }
  const missing =
    missingBundleFile('widget', release.widgetDir) ??
    missingBundleFile('markdownApp', release.markdownAppDir);
  if (missing) return { reuse: false, reason: `the live release is missing ${missing}` };
  return { reuse: true, release, sourceRef: ref };
}

export interface BootClientDeps {
  root: string;
  sources: ClientSources;
  deploySource: DeploySource | null;
  force?: boolean;
  /** Builds one package's bundle; resolves with its exit status. */
  build(pkg: 'widget' | 'workspaces-app'): Promise<number | null>;
  log(line: string): void;
  now?: number;
}

/**
 * Reuse the live release when it is this source's build; otherwise build both
 * packages and publish (or fall back to the last good release, as before).
 */
export async function prepareBootClient(
  deps: BootClientDeps,
): Promise<PreparedClient & { reused: boolean }> {
  const verdict = reusableClientRelease(deps);
  if (verdict.reuse) {
    deps.log(
      `[supervisor] client build skipped: the live release ${verdict.release.id} was built ` +
        `from ${verdict.sourceRef}, which is what this checkout is on`,
    );
    // A reuse is a good publish for the stale alarm's purposes: the browser
    // runs the code this source builds.
    recordPublishAttempt(deps.root, { ok: true }, deps.now);
    return {
      releaseDir: verdict.release.releaseDir,
      widget: verdict.release.widgetDir,
      markdownApp: verdict.release.markdownAppDir,
      stale: false,
      consecutiveFailures: 0,
      reused: true,
    };
  }
  deps.log(`[supervisor] building the client: ${verdict.reason}`);
  const failures: string[] = [];
  for (const pkg of ['widget', 'workspaces-app'] as const) {
    if ((await deps.build(pkg)) !== 0) {
      failures.push(pkg);
      deps.log(`[supervisor] ${pkg} build FAILED`);
    }
  }
  // A failed build must not be published even if dist LOOKS complete — the
  // workspaces-app build writes app.js before its second entrypoint, so a late
  // failure leaves a dist that passes a file-existence check and is wrong.
  const prepared = prepareClientRelease({
    root: deps.root,
    sources: deps.sources,
    ...(deps.deploySource ?? {}),
    ...(failures.length > 0 ? { buildError: `${failures.join(' + ')} build failed` } : {}),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  return { ...prepared, reused: false };
}
