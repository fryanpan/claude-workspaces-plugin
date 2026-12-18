/**
 * ── A lead's push through its board server, as a registered feature ──
 *
 * Claims `/workspaces/<board>/git/` alone. The pusher's records and bundles
 * live under `<dataDir>/git-push/`; its credential is the one the boot read
 * (`server-deps.ts`, `git-push/credential.ts`), or none, which refuses every
 * push with 503. A repo the board reaches through the Mac goes to `gitProxy`,
 * which `server.ts` also hands the relay's routes (`git-proxy-link.ts`).
 */
import type { FeatureModule } from '../feature-module.ts';
import { GitPusher } from '../git-push/pusher.ts';
import type { FeatureDeps } from './feature-routes-context.ts';
import { handleGitFetchRoute } from './git-fetch.ts';
import { handleGitPushRoutes } from './git-push.ts';

export const gitPushFeature: FeatureModule<FeatureDeps> = {
  name: 'git-push',
  start: (deps) => {
    const { dataDir, opts, taskStore, boardOfSocket, personAccessOn, gitProxy, j } = deps;
    const gp = opts.gitPush;
    const pusher = new GitPusher({
      dataDir,
      taskStore,
      personAccessOn,
      proxy: gitProxy,
      credential: gp?.credential ?? (async () => null),
      ...(gp?.remoteUrlFor ? { remoteUrlFor: gp.remoteUrlFor } : {}),
      ...(gp?.runGit ? { runGit: gp.runGit } : {}),
      ...(gp?.approvedRetryMs ? { approvedRetryMs: gp.approvedRetryMs } : {}),
    });
    const boardExists = (id: string) => taskStore.getWorkspace(id) !== undefined;
    return {
      routes: async (rq) =>
        (await handleGitPushRoutes({ pusher, boardExists, boardOfSocket, j }, rq)) ??
        handleGitFetchRoute({ dataDir, proxy: gitProxy, boardExists, boardOfSocket, j }, rq),
      stop: () => {
        pusher.stop();
        gitProxy.stop();
      },
    };
  },
};
