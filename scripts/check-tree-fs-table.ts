/**
 * The lead-tree gate's table (`scripts/check-tree-fs.ts`): every module in
 * `packages/server/src` and `packages/core/src` that can reach a file or
 * start a process, and how it stands toward a walled lead's folders. The
 * call sites behind each label are in
 * docs/architecture/lead-tree-containment.md, sections A–K.
 *
 * - `tree-fs`: reaches a lead's folder only through `PathGuards` or
 *   `tree-fs.ts` (and, for git, `git-contained.ts`).
 * - `refused-when-covered`: asks `covers` / `gitBarred` before any I/O and
 *   does nothing for a covered path.
 * - `spelling-only`: takes a `realpath` to compare spellings; every read or
 *   write after it goes through `tree-fs` (section G).
 * - `never-covered`: acts only inside a mount or the meetings home, which a
 *   covered folder never is (section F).
 * - `watch-only`: an `fs.watch`, or an open of a folder, that reads no file
 *   (section H).
 * - `data-dir`: the server's own data folder.
 * - `owner-checkout`: the owner's own checkouts, prod's or the plugin
 *   cache, never a lead's folder.
 * - `no-path`: starts a process it hands no path, so it reaches no file.
 * - `not-in-inventory`: the inventory's grep found no path by which it acts
 *   on a lead's folder. A module added after this table was written gets a
 *   label someone chose for it, not this one.
 */
export type TreeFsLabel =
  | 'tree-fs'
  | 'refused-when-covered'
  | 'spelling-only'
  | 'never-covered'
  | 'watch-only'
  | 'data-dir'
  | 'owner-checkout'
  | 'no-path'
  | 'not-in-inventory';

export const TREE_FS_TABLE: Readonly<Record<string, TreeFsLabel>> = {
  'packages/core/src/discovery-file.ts': 'not-in-inventory',
  'packages/core/src/safe-file.ts': 'not-in-inventory',
  'packages/server/src/activity-backfill.ts': 'not-in-inventory',
  'packages/server/src/activity-lock.ts': 'not-in-inventory',
  'packages/server/src/activity-repair-owner.ts': 'not-in-inventory',
  'packages/server/src/activity.ts': 'refused-when-covered',
  'packages/server/src/agent-comment-queue.ts': 'not-in-inventory',
  'packages/server/src/agent-note-log.ts': 'not-in-inventory',
  'packages/server/src/agent-voice-queue.ts': 'not-in-inventory',
  'packages/server/src/agent-watches.ts': 'not-in-inventory',
  'packages/server/src/allow-rules.ts': 'not-in-inventory',
  'packages/server/src/attachment-privacy.ts': 'not-in-inventory',
  'packages/server/src/auth/agent-caller.ts': 'not-in-inventory',
  // `<dataDir>/agent-grant-tokens.json`, a path built from the data dir alone.
  'packages/server/src/auth/agent-grant-token.ts': 'data-dir',
  'packages/server/src/auth/board-agent-token.ts': 'not-in-inventory',
  'packages/server/src/auth/board-signin.ts': 'data-dir',
  'packages/server/src/auth/owner-signin-record.ts': 'data-dir',
  'packages/server/src/auth/session-revocations.ts': 'not-in-inventory',
  'packages/server/src/board-socket-roots.ts': 'not-in-inventory',
  'packages/server/src/board-sockets.ts': 'not-in-inventory',
  'packages/server/src/board-summary.ts': 'not-in-inventory',
  'packages/server/src/bound-file-sync/board-sync.ts': 'not-in-inventory',
  'packages/server/src/bound-file-sync/doc-mirror.ts': 'tree-fs',
  'packages/server/src/bound-file-sync/sync-config.ts': 'not-in-inventory',
  'packages/server/src/bound-path-checked.ts': 'tree-fs',
  'packages/server/src/bound-path-guard.ts': 'tree-fs',
  'packages/server/src/bound-root-view.ts': 'not-in-inventory',
  'packages/server/src/chat-audit.ts': 'not-in-inventory',
  'packages/server/src/client-release.ts': 'not-in-inventory',
  'packages/server/src/coach/setup.ts': 'not-in-inventory',
  // `<dataDir>/cold-threads.json`, a path built from the data dir alone.
  'packages/server/src/cold-threads-cache.ts': 'data-dir',
  'packages/server/src/component-build.ts': 'tree-fs',
  // `<dataDir>/component-grants.json`, a path built from the data dir alone.
  'packages/server/src/component-grants.ts': 'data-dir',
  'packages/server/src/component-cdn.ts': 'data-dir',
  'packages/server/src/connector/snapshot.ts': 'not-in-inventory',
  'packages/server/src/dependency-install.ts': 'owner-checkout',
  'packages/server/src/deploy-log.ts': 'owner-checkout',
  'packages/server/src/deploy-relays.ts': 'owner-checkout',
  'packages/server/src/deploy-source.ts': 'owner-checkout',
  'packages/server/src/deploy.ts': 'owner-checkout',
  'packages/server/src/dispatch-registry.ts': 'watch-only',
  'packages/server/src/dispatch-reports.ts': 'not-in-inventory',
  'packages/server/src/doc-component-builds.ts': 'tree-fs',
  // A grant folder: `allows`/`covers` on the doc and the folder as named
  // before any realpath or stat, and again on the real path (section A).
  'packages/server/src/doc-components-agent.ts': 'refused-when-covered',
  'packages/server/src/doc-copies.ts': 'tree-fs',
  'packages/server/src/doc-create-conflict.ts': 'spelling-only',
  'packages/server/src/doc-edit-ops.ts': 'not-in-inventory',
  'packages/server/src/doc-file-frame.ts': 'tree-fs',
  'packages/server/src/doc-file-listing.ts': 'tree-fs',
  'packages/server/src/doc-file-page-cache.ts': 'tree-fs',
  'packages/server/src/doc-file-relocate.ts': 'tree-fs',
  'packages/server/src/doc-git-modified.ts': 'refused-when-covered',
  'packages/server/src/doc-identity-check.ts': 'not-in-inventory',
  'packages/server/src/doc-identity-journal.ts': 'not-in-inventory',
  'packages/server/src/doc-identity-migration.ts': 'not-in-inventory',
  'packages/server/src/doc-identity-renames.ts': 'refused-when-covered',
  'packages/server/src/doc-image-store.ts': 'tree-fs',
  'packages/server/src/doc-index.ts': 'not-in-inventory',
  'packages/server/src/doc-key.ts': 'refused-when-covered',
  'packages/server/src/doc-move.ts': 'never-covered',
  'packages/server/src/doc-origin-repo.ts': 'refused-when-covered',
  'packages/server/src/doc-store-workspaces.ts': 'tree-fs',
  // `<dataDir>/_history/<docId>.yhist`, a path built from the data dir alone.
  'packages/server/src/doc-history/log.ts': 'data-dir',
  // The same folder's sizes, and the free space of the data dir's volume.
  'packages/server/src/doc-history/space.ts': 'data-dir',
  'packages/server/src/doc-state/disk.ts': 'data-dir',
  'packages/server/src/doc-store.ts': 'tree-fs',
  // `<dataDir>/workspaces/<id>.events.jsonl`, a path built from the data dir.
  'packages/server/src/event-log-tail.ts': 'data-dir',
  'packages/server/src/file-binding.ts': 'tree-fs',
  'packages/server/src/file-stamp.ts': 'tree-fs',
  'packages/server/src/folder-watch.ts': 'tree-fs',
  'packages/server/src/fs-scan-contained.ts': 'tree-fs',
  'packages/server/src/fs-scan.ts': 'tree-fs',
  // Reads Xcode's folders and starts `xcrun`, never a lead's.
  'packages/server/src/git-binary.ts': 'no-path',
  'packages/server/src/git-contained.ts': 'tree-fs',
  'packages/server/src/git-diff.ts': 'tree-fs',
  'packages/server/src/git-hardening.ts': 'refused-when-covered',
  'packages/server/src/git-provenance.ts': 'refused-when-covered',
  // `<dataDir>/git-push/`: bundles and records under ids the server makes.
  'packages/server/src/git-push/body-file.ts': 'data-dir',
  'packages/server/src/git-push/credential.ts': 'not-in-inventory',
  'packages/server/src/git-push/git.ts': 'owner-checkout',
  'packages/server/src/git-push/policy.ts': 'not-in-inventory',
  'packages/server/src/git-push/records.ts': 'data-dir',
  'packages/server/src/git-push/run.ts': 'not-in-inventory',
  // The git relay's own process, on the Mac: its config and secrets under
  // `~/.config/claude-workspaces/` and its scratch repos under its state
  // folder. No job from a project machine can name a path.
  'packages/server/src/git-relay/config.ts': 'data-dir',
  'packages/server/src/git-relay/jobs.ts': 'data-dir',
  'packages/server/src/git-relay/ledger.ts': 'data-dir',
  'packages/server/src/git-relay/relay.ts': 'data-dir',
  'packages/server/src/github-hub.ts': 'not-in-inventory',
  'packages/server/src/github-relay/relay-config.ts': 'not-in-inventory',
  // One fixed file under prod's own root, `~/Library/Application Support/
  // claude-workspaces/google-maps-key` (beside prod's checkout), or the path
  // the operator's `CW_GOOGLE_MAPS_KEY_FILE` names; read once at boot, never
  // a path a doc or a lead supplies.
  'packages/server/src/google-maps-key.ts': 'owner-checkout',
  'packages/server/src/google-oauth.ts': 'not-in-inventory',
  // Opens and closes one folder of a drive to learn whether the drive
  // answers. It reads nothing in it, and only a folder can be opened.
  'packages/server/src/held-drives.ts': 'watch-only',
  'packages/server/src/home-brief.ts': 'not-in-inventory',
  'packages/server/src/home-remote-tokens.ts': 'data-dir',
  'packages/server/src/home-remotes-config.ts': 'not-in-inventory',
  'packages/server/src/identities.ts': 'not-in-inventory',
  'packages/server/src/identity-links.ts': 'not-in-inventory',
  'packages/server/src/inbox/config.ts': 'not-in-inventory',
  'packages/server/src/inbox/json-file.ts': 'not-in-inventory',
  'packages/server/src/inbox/send-keychain.ts': 'not-in-inventory',
  'packages/server/src/keep-moving-verdict.ts': 'not-in-inventory',
  'packages/server/src/lead-chat/files.ts': 'data-dir',
  'packages/server/src/lead-chat/lead-model.ts': 'data-dir',
  'packages/server/src/lead-chat/log.ts': 'not-in-inventory',
  'packages/server/src/lead-chat/meeting.ts': 'not-in-inventory',
  'packages/server/src/lead-chat/pane.ts': 'no-path',
  'packages/server/src/library-folders.ts': 'data-dir',
  'packages/server/src/library-lister.ts': 'tree-fs',
  'packages/server/src/machine-burn-timer.ts': 'owner-checkout',
  'packages/server/src/meeting-home.ts': 'never-covered',
  'packages/server/src/meeting-notes-target.ts': 'not-in-inventory',
  'packages/server/src/meeting-raw.ts': 'not-in-inventory',
  'packages/server/src/meetings.ts': 'not-in-inventory',
  'packages/server/src/middleware/loopback-uid-door.ts': 'not-in-inventory',
  'packages/server/src/mockup-capture.ts': 'tree-fs',
  // Reads this server's own widget and app builds, by names that stay inside them.
  'packages/server/src/mockup-frame-scripts.ts': 'owner-checkout',
  'packages/server/src/mockup-versions.ts': 'data-dir',
  'packages/server/src/mount-reconcile.ts': 'refused-when-covered',
  'packages/server/src/mount-registry-file.ts': 'not-in-inventory',
  'packages/server/src/mount-scan.ts': 'refused-when-covered',
  'packages/server/src/mount-store.ts': 'refused-when-covered',
  'packages/server/src/note-list-gap-corpus.ts': 'not-in-inventory',
  'packages/server/src/notes-cost-store.ts': 'not-in-inventory',
  'packages/server/src/notes-heading-store.ts': 'not-in-inventory',
  'packages/server/src/notes-method-store.ts': 'not-in-inventory',
  'packages/server/src/notes-prompt-store.ts': 'not-in-inventory',
  'packages/server/src/notes-quality-filed-store.ts': 'not-in-inventory',
  'packages/server/src/notes-quality-store.ts': 'not-in-inventory',
  'packages/server/src/notes-tick-timing.ts': 'not-in-inventory',
  'packages/server/src/notes-timing.ts': 'not-in-inventory',
  'packages/server/src/notes-written-blocks.ts': 'not-in-inventory',
  'packages/server/src/org-relay/relay-bearers.ts': 'not-in-inventory',
  'packages/server/src/org-relay/relay-config.ts': 'not-in-inventory',
  'packages/server/src/org-relay/relay-log.ts': 'not-in-inventory',
  'packages/server/src/page-loads.ts': 'not-in-inventory',
  'packages/server/src/permission-grants.ts': 'not-in-inventory',
  // `<dataDir>/person-agent-links.json`, a path built from the data dir alone.
  'packages/server/src/person-agent-link.ts': 'data-dir',
  'packages/server/src/plugin-refresh.ts': 'owner-checkout',
  'packages/server/src/plugin-release.ts': 'not-in-inventory',
  'packages/server/src/pre-compact-backup.ts': 'data-dir',
  // `<dataDir>/private-messages/<pair>.jsonl`; ids are percent-encoded into one
  // file name, so no id names a path outside that folder.
  'packages/server/src/private-messages.ts': 'data-dir',
  'packages/server/src/private-meta.ts': 'not-in-inventory',
  'packages/server/src/prompt-store.ts': 'not-in-inventory',
  'packages/server/src/public-host.ts': 'not-in-inventory',
  'packages/server/src/push-store.ts': 'not-in-inventory',
  'packages/server/src/reading-time-backfill.ts': 'not-in-inventory',
  'packages/server/src/ready-nudge.ts': 'not-in-inventory',
  'packages/server/src/real-path.ts': 'spelling-only',
  'packages/server/src/recall-calendar.ts': 'not-in-inventory',
  'packages/server/src/repo-registry-file.ts': 'not-in-inventory',
  'packages/server/src/review-answer-ledger.ts': 'not-in-inventory',
  'packages/server/src/review-archive.ts': 'not-in-inventory',
  // `<dataDir>/done-when-ready-told.json`, a path built from the data dir alone.
  'packages/server/src/review-items/done-when-ready.ts': 'data-dir',
  'packages/server/src/review-plan.ts': 'not-in-inventory',
  'packages/server/src/review-ranks.ts': 'not-in-inventory',
  'packages/server/src/review-size-prefs.ts': 'not-in-inventory',
  'packages/server/src/routes/doc-assets.ts': 'tree-fs',
  'packages/server/src/routes/doc-components.ts': 'data-dir',
  'packages/server/src/routes/doc-voice-feedback.ts': 'not-in-inventory',
  'packages/server/src/routes/git-proxy-link.ts': 'data-dir',
  'packages/server/src/routes/git-push.ts': 'not-in-inventory',
  'packages/server/src/routes/library-routes-context.ts': 'tree-fs',
  'packages/server/src/routes/meetings-calendar.ts': 'not-in-inventory',
  'packages/server/src/routes/mount-file.ts': 'refused-when-covered',
  'packages/server/src/routes/mounts-api.ts': 'refused-when-covered',
  'packages/server/src/routes/review-raw.ts': 'tree-fs',
  'packages/server/src/routes/shell-static.ts': 'tree-fs',
  'packages/server/src/routes/workspace-content.ts': 'tree-fs',
  'packages/server/src/routes/workspace-embeds.ts': 'not-in-inventory',
  'packages/server/src/routes/workspace-lead-chat-files.ts': 'data-dir',
  'packages/server/src/routes/workspace-next.ts': 'not-in-inventory',
  'packages/server/src/safe-path.ts': 'spelling-only',
  'packages/server/src/secret-store.ts': 'not-in-inventory',
  // `<dataDir>/seed-board.json`, a path built from the data dir alone.
  'packages/server/src/seed-board.ts': 'data-dir',
  'packages/server/src/server-config.ts': 'not-in-inventory',
  'packages/server/src/server-deps.ts': 'not-in-inventory',
  'packages/server/src/server-starts.ts': 'not-in-inventory',
  'packages/server/src/settings-allow-file.ts': 'not-in-inventory',
  'packages/server/src/share/keychain.ts': 'not-in-inventory',
  'packages/server/src/share/link-session.ts': 'not-in-inventory',
  'packages/server/src/share/share-links.ts': 'not-in-inventory',
  'packages/server/src/share/shares.ts': 'not-in-inventory',
  'packages/server/src/share/sharing-gate.ts': 'not-in-inventory',
  'packages/server/src/share/url-signing.ts': 'not-in-inventory',
  'packages/server/src/sharing-notice.ts': 'not-in-inventory',
  'packages/server/src/shells.ts': 'not-in-inventory',
  'packages/server/src/slow-fs.ts': 'tree-fs',
  'packages/server/src/spoken-reply/interview-log.ts': 'not-in-inventory',
  'packages/server/src/spoken-reply/timings.ts': 'not-in-inventory',
  'packages/server/src/sse-marks.ts': 'not-in-inventory',
  'packages/server/src/stall-escalation.ts': 'not-in-inventory',
  'packages/server/src/stall-nudge.ts': 'not-in-inventory',
  'packages/server/src/supervisor-boot-steps.ts': 'not-in-inventory',
  'packages/server/src/supervisor-hang-capture.ts': 'not-in-inventory',
  'packages/server/src/supervisor-reap.ts': 'not-in-inventory',
  'packages/server/src/supervisor-restarts.ts': 'not-in-inventory',
  'packages/server/src/task-event-bus.ts': 'not-in-inventory',
  'packages/server/src/task-persistence.ts': 'not-in-inventory',
  'packages/server/src/thread-opener-proofs.ts': 'not-in-inventory',
  'packages/server/src/thread-seen.ts': 'data-dir',
  'packages/server/src/tree-fs-create.ts': 'tree-fs',
  'packages/server/src/tree-fs-native.ts': 'tree-fs',
  'packages/server/src/tree-fs.ts': 'tree-fs',
  'packages/server/src/uptime.ts': 'not-in-inventory',
  'packages/server/src/voice-api/tokens.ts': 'not-in-inventory',
  'packages/server/src/voice-feedback-store.ts': 'not-in-inventory',
  'packages/server/src/waiting-unfiled-sidecar.ts': 'not-in-inventory',
};
