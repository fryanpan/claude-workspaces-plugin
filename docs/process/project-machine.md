# A project machine on Fly

One client project's board server runs on a Fly Machine of its own, reached
only through a Cloudflare Tunnel the machine dials out to, with its data dir
backed up, encrypted, to a bucket of the project's own. Every step is a
script an agent runs from the Mac; the files are in `infra/project-machine/`.
`<project>` below is a short lower-case name, used for every resource.

## What is on the machine

| Part | What it does |
| --- | --- |
| `Dockerfile` | The board server and both browser bundles, cloudflared, Claude Code (pinned by version and sha512), tmux and an SSH client, and seven users: `cw` for the server, `cwtunnel` for cloudflared, `cwbackup` for the backup upload, `lead` for the lead agent, `cwdev` for the project's dev server, `cwrelease` for the release check, `cwstore` for the transcript store's sender |
| `fly.toml` | One machine, one volume at `/data`, no public service ports. `deploy.ts` writes the app name and size in at deploy time |
| `entrypoint.sh` | Stays root and starts the server on `127.0.0.1:8787` as `cw`, the tunnel as `cwtunnel`, the lead agent's supervisor as `lead`, the project's dev server as `cwdev` when one is configured, a loopback health check, the backup loop and the release check as `cwrelease`; if any stops, the machine exits and Fly restarts it. Each child gets only its own secrets, so no child's user can read another's |
| `lead.sh` | Keeps one Claude Code session running in a tmux session named `lead`, and starts it again when it ends (below) |
| `github-known-hosts.txt` | GitHub's SSH host keys, installed as `/etc/ssh/ssh_known_hosts` for the lead's git |
| `backup-once.sh`, `backup.ts` | Tars the data dir and the agents' session transcripts and encrypts them to the project's public key as `cw`, then PUTs the file to the bucket as `cwbackup`. Every 6 hours, the first an hour after boot |
| `release-cli.ts`, `release-store.ts`, `release-manifest.ts` | Checks for a newer signed release, chooses which app the server boots, and rolls a release back that did not stay up ("Releases", below) |
| `lead-plugin.ts` | Writes the running release's plugin, checked against its signature, to the folder the lead loads ("Its plugin", below) |
| `release-wait.sh`, `release-lead.ts` | Holds the restart into a new release until the lead is idle, for an hour at most ("A release waits for the lead", below) |
| `restore.ts` | Decrypts a downloaded snapshot onto a data dir (and a transcripts dir) that is missing or empty. Refuses anything else |
| `store-uploader.ts`, `store-sender.ts`, `store-spool.ts` | Every minute, seals the new lines of each session transcript and analytics log into a spool, as the user that owns them (`cw`, then `lead`); `cwstore` puts what it finds there into the transcript store ("The transcript store", below) |

**What a snapshot holds.** The data dir, which carries every board's docs,
tasks, analytics events (`workspaces/<board>.events.jsonl`) and agent notes
(`workspaces/<board>.agent-notes.jsonl`); and Claude Code's session
transcripts. The entrypoint points the `cw` user's `~/.claude/projects` at
`/data/claude-projects` on the volume, so transcripts survive a restart and
are snapshotted with the board. The rest of `~/.claude`, which holds Claude
Code's own credentials, stays off the volume and out of every snapshot.

**The machine holds only the public half of the backup key.** It can write
snapshots but cannot read one back, and the bucket sees only ciphertext.
The private half (the identity) is in the Mac's Keychain as
`cw-<project>-backup-identity`, and without it no snapshot restores.

**The bucket credential is write-only.** It may put objects under
`snapshots/` and cannot read, list or delete them. What it can still do is
in the [README](../../infra/project-machine/README.md#why-tigris-for-the-bucket).

**Claude calls spend the org's own key and no other.** The server reads
`CW_ORG_ANTHROPIC_API_KEY` (a Fly secret) for every Claude call, and nothing
else: no Mac Keychain item, no eval key, no `ANTHROPIC_API_KEY`, no access
token. Without it every Claude call is refused, and the boot log names the
secret to set. At boot the server also removes every other org's key and every
gh token from its own environment, and logs an error if a gh login file is on
disk. `CW_PROJECT_PROFILE` picks the features: `standard` (the default) runs
each one whose key is set; `claude-only` turns off transcription, ElevenLabs and
Gemini, and the doc and board pages say so
(`packages/server/src/project-profile.ts`). `machine:deploy` sets the key
only when the Keychain holds `cw-<project>-anthropic-api-key`, which a person
adds; a project without one runs with Claude off.

## Adding a project

No step here is a commit, a pull request or a merge. This repository is
public, so the list of project machines is not in it: it is one file on the
Mac, and GitHub gets a copy as the secret `CW_PROJECT_MACHINES`
(`infra/project-machine/machine-list.ts` says what an entry holds, and
`machines.example.json` beside it shows one). Run these on the Mac, in order:

1. **Give the project its hostname.** Add
   `"<project>": "<project>-origin.<zone>"` to the router config's `projects`
   ("The tunnel", below), run `bun run cf:sync-config`, and wait for the
   `cloudflare` run it starts to pass. It makes the tunnel.
2. **Put the project on the list.**

   ```bash
   bun run machine:projects add <project> --memory 2048 --lead-token <label> \
     --seed-board "<board name>" --seed-owner-only [--push-repo <owner/name>]...
   ```

   This is the one command that adds a project. It checks the entry, gives
   the project the next number `<n>`, saves the Mac's list and sends it to
   GitHub. From here until step 3 passes, a `fly.yml` run fails for this
   machine alone, because it has no deploy token yet.
3. **Make the machine.** `gh workflow run fly-provision.yml --ref main -f
   machine=<n>`, and wait for it to pass.
4. **Take what it made for the Mac.** `bun run handoff:pull` puts the backup
   key, the bucket credential and the Mac's token for the app in place.
5. **Read Cloudflare again.** `gh workflow run wall-read.yml --ref main`, and
   wait for it to pass. The Mac's next deploy takes the tunnel from this
   read. Without a read newer than step 1 it stops with "the Terraform state
   has no tunnel".
6. **Deploy from the Mac.** `bun infra/project-machine/machines.ts deploy
   --project <project>`, without `--no-terraform-outputs`: this is the deploy
   that sets the sign-in address and the owner. With the sign-in service's
   master key in the Keychain (`infra/signin-broker/README.md`) it also gives
   the project its secret for that service, and Google sign-in works with no
   step in Google's console. Without the key it sets the old Google client
   and prints the return address to add there by hand.
7. **Move the board**, if the project has one on the Mac ("Moving a board
   onto the machine", below), or take the id of the board the machine seeded
   ("The lead agent", below). Put the id in the entry's `leadBoard`, run
   `bun run machine:projects sync`, and repeat step 6, which also sets the
   lead's token.
8. **Check it** with `bun run machine:ready <project>` ("Checking the machine
   is ready", below), after the relays and Home are set up.

### The list of machines

| To | Run on the Mac |
| --- | --- |
| See the list | `bun run machine:projects list` |
| Add a project | `bun run machine:projects add <project> ...` |
| Change a setting | edit `~/Library/Application Support/claude-workspaces/project-machines/machines.json`, then `bun run machine:projects sync` |
| Take a machine off | `bun run machine:projects retire <project>`: CI stops deploying it and renewing its tokens. Its Fly app still runs, and its GitHub environment stays until somebody deletes it |

- **A number is a machine's public name.** GitHub shows anyone a run's job
  names, environments and inputs, so those say `<n>` and `fly-p<n>`. A number
  is never given to a second project: a retired one stays on the list, and a
  list with a number missing is refused.
- **Nobody reviews a change to the list.** So `add`, `retire` and `sync` print
  what changes against the last list sent, and keep a dated copy of each list
  sent in `history/` beside the file. Every check on an entry runs before it
  is sent, and again in each job that reads it.
- **A missing or unreadable list fails.** A job without the secret ends red
  and deploys nothing. On the Mac every command that needs the list stops. If
  the file is lost, copy the newest one in `history/` back. Do not start a new
  list: numbers would begin again at 1 and land on other projects'
  environments.
- **A job hides every name on the list from its log** before it runs anything
  else that has the list (`mask-names.ts`).

### Moving to the private list, once

The list was committed until December 2026. Run these on the Mac, in order.

**Before the merge**

1. Write the two private files from the committed ones. `<old>` is the commit on main just before the merge:
   ```bash
   D="$HOME/Library/Application Support/claude-workspaces/project-machines"
   mkdir -p -m 700 "$D" && umask 077
   git show <old>:infra/project-machine/machines.json | jq '{nextNumber: ((.machines | length) + 1), machines: [.machines | to_entries[] | {number: (.key + 1)} + .value], retired: []}' > "$D/machines.json"
   git show <old>:infra/org-relay/seats.json | jq '{seats: [.seats[] | select(.project)]}' > "$D/seats.json"
   ```
2. From a checkout of the branch: `bun run machine:projects list`, check it, then `bun run machine:projects sync`. The old workflows do not read the secret.
3. Check that no `fly.yml`, `fly-provision.yml` or `fly-ci-tokens.yml` run is in progress, then `gh workflow disable fly.yml`. The merge would otherwise start it at once, and each deploy job would fail for want of a token. The new environments cannot be made before the merge: the org token's environment admits main alone.

**Merge, then straight away**

4. `gh workflow run fly-ci-tokens.yml --ref main`. It makes each `fly-p<n>` environment, its main-only rule and its token. It deletes nothing: the old environments and tokens stay.
5. When it passes: `gh workflow enable fly.yml`, then `gh workflow run fly.yml --ref main`. Every deploy job must pass. This also covers any merge that landed while it was disabled.
6. Deploy the Mac's server, run `bun run handoff:pull`, dispatch `wall-read.yml`, then run the daily wall report.
7. Only when 5 and 6 pass, delete the old environments and their deployment records. **This cannot be undone**, and it ends the way back below:
   ```bash
   R=fryanpan/claude-workspaces-plugin
   D="$HOME/Library/Application Support/claude-workspaces/project-machines"
   jq -r '.machines[].project' "$D/machines.json" | while read -r p; do
     ids=$(gh api --paginate "repos/$R/deployments?environment=fly-$p&per_page=100" --jq '.[].id')
     echo "$ids" | while read -r id; do
       [ -n "$id" ] || continue
       gh api -X POST "repos/$R/deployments/$id/statuses" -f state=inactive --silent </dev/null
       gh api -X DELETE "repos/$R/deployments/$id" --silent </dev/null
     done
     gh api -X DELETE "repos/$R/environments/fly-$p" --silent </dev/null
   done
   gh api "repos/$R/environments?per_page=100" --jq '.environments[].name'
   ```
   The last line must show no project's name. It leaves `fly-p<n>`, `fly-org`, `fly-org-read` and `fly-appkit-staging`. Old workflow runs still show the old job names.

**If a step fails**

| Failed | State | Do |
| --- | --- | --- |
| 1 or 2 | no deploy changed | fix the file, run `sync` again |
| merged without 2 | nothing deployed; `fly-ci-tokens.yml` fails without the list | run step 2, go on from 4 |
| 4 | machines run on as they were; some `fly-p<n>` may exist; `fly.yml` is still disabled | dispatch it again; it writes every token afresh |
| 5 | a failed machine is handled by the deploy as before; the others are unaffected | fix and dispatch again |
| any before 7, to go back | old environments and tokens work for up to 90 days from their last cut | revert the pull request, which commits the names again, and run `gh workflow enable fly.yml` |

## What the deploy needs

Since the keeper retired ([keeper.md](keeper.md), "Retired"), the Mac holds
no Fly org token and no Cloudflare token. Two workflows hold them:

- **Making a project** (its app, volume, bucket, backup key, push keys and
  tunnel token) is `.github/workflows/fly-provision.yml`, dispatched on main
  with the machine's number once the list holds it. Its `outputs` job,
  in `cloudflare-prod`, reads the tunnel token and the Access settings and
  seals them to `fly-org`. Its `provision` job, in `fly-org` with the org
  token, runs `machine:deploy`. What that run makes for the Mac (the backup
  identity, the bucket's admin key, the Mac's token for the app) is sealed to
  the Mac and stored by `bun run handoff:pull` (`infra/handoff/`).
- **Every other `fly` call on the Mac** runs with that app's own token, which
  `.github/workflows/fly-ci-tokens.yml` cuts every Monday (the app, Fly's
  builder and WireGuard, so `fly ssh` and `fly logs` work; 14 days). A
  missing or expiring token is pulled on the first `fly` call that needs it.
  A command that names no app, or makes one, is refused with a pointer to
  `fly-provision.yml`.

So the Mac needs `flyctl` (`brew install flyctl`, no `fly auth login`), its
handoff key (`bun run handoff:keygen mac`, once), and `gh` signed in.

## Deploy

```bash
bun run machine:deploy --project <project> [--memory 512] [--volume-gb 1] [--region sjc]
    [--tunnel quick|named] [--tf-env prod|staging] [--dry-run]
```

For a project on the machine list, use `bun
infra/project-machine/machines.ts deploy --project <project>`: it passes
the entry's settings. `machine:deploy` by hand gets the same result. It
fills in the entry's tunnel, memory, lead board, push repos and seed board
where you leave them out, and refuses a value that differs from the entry,
so a run that forgets `--seed-board` no longer removes the seed board's
settings. To change a
listed machine's settings, change its entry ("The list of machines", above).

It reads what exists and does only what is missing. Steps 1 to 5 and the
push keys run only inside `fly-provision.yml`; on the Mac a run that would
make one is refused before anything changes, naming the workflow.

1. The app `cw-<project>` in the shared org, on a private network of the same
   name, so no other project's machine can reach it.
2. The volume `cw_data`.
3. The backup key pair. The identity is sealed to the Mac, which stores it
   in the Keychain and never replaces it: a new one would orphan every
   snapshot.
4. The Tigris bucket `cw-<project>-backups`. Its admin credential is sealed
   to the Mac, which stores it as `cw-<project>-bucket-admin`; the machine
   never gets it.
5. The machine's write-only credential (`cw-<project>-backup-writer`), and
   the bucket made a Tigris snapshot bucket, so a snapshot the machine
   overwrites stays readable at its earlier version. A snapshot bucket cannot
   expire objects, so old snapshots are kept; a 30-day rule an older run set
   is removed first, because Tigris refuses the switch while one exists.
6. The machine's secrets, set through `fly secrets import` on stdin so no
   value is ever an argument. Each is set only when `fly secrets list` does
   not name it yet; a dry run prints each name and where its value comes
   from, never the value.
7. The image, built by Fly's remote builder from `git archive <ref>` (HEAD by
   default), so no local `node_modules`, data dir or uncommitted file is in
   it. It is labelled with the commit; a run on the same commit and size does
   not rebuild.
   Its `bun install` and its two browser bundles are each stopped after three
   minutes and tried up to three times (`image-install.sh`,
   `image-bundle.sh`), because one that hung held every project's build. CI
   deploys one project at a time, so the first job builds the image and the
   others reuse its layers.

A run over a finished project prints `nothing to do`. The last lines name the
machine, its commit and size, and the tunnel address.

### The owner and Access settings

The same step gives the server what it needs to admit its owner on the
project's own hostname:

| Setting | From |
| --- | --- |
| `CW_OWNER_EMAIL` | the Keychain's `cw-board-owner-email` |
| `CW_PUBLIC_BASE_URL` | `https://` and the project's router host |
| `CW_SIGNIN_ORIGIN` | the same: the origin Better Auth signs in at |
| `CF_ACCESS_TEAM_DOMAIN` | the account's Access organization (`auth_domain`) |
| `CF_ACCESS_AUD` | the Access application `board <project>` |
| `CF_ACCESS_HOST_AUDS` | each of the project's hosts, to that audience |
| `CW_PROXIED_TRUSTED_HOSTS` | the project's hosts |
| `CW_SIGNIN` | `better-auth`, for a project with no Access application only |
| `CW_SIGNIN_BROKER_SECRET` | derived from the Keychain's `signin-broker-master-key` for the router host |
| `CW_GOOGLE_CLIENT_ID`, `CW_GOOGLE_CLIENT_SECRET` | the Keychain's `cw-google-signin-client-id` and `-secret`, instead of the row above (next section) |

Every row but the first and the last two comes from the Terraform outputs, so deploy reads no
Cloudflare API for them. Where they come from depends on whether the run
holds the state bucket's credential (`AWS_ACCESS_KEY_ID` /
`AWS_SECRET_ACCESS_KEY`, or `cloudflare-r2-tfstate` or the secret card's two
entries in the Keychain); `infra/project-machine/mac-outputs.ts` decides:

- **With the credential**, `terraform output` against the prod state, or the
  environment `--tf-env` names (`infra/cloudflare/outputs.ts`).
- **Without it, or when the state refuses it**, the newest sealed wall read (`wall-read.yml`, read with `gh` and
  opened with the Mac's handoff key, as `machine:wall-report` does). The
  Mac's Cloudflare credentials were retired, but its Keychain may still hold
  the revoked state key, so a `terraform init` the state bucket refuses with
  a 401 or 403 falls back here too, with one line saying the state was
  refused and which run, how old, it used instead. Any other failure (a
  network error, a 5xx) stops the run rather than use an older read. It holds
  prod's outputs only, so `--tf-env staging` without the credential fails.
  A read older than 36 hours, or no readable read at all, fails the run
  before Fly is touched, and the message names the fix:
  `gh workflow run wall-read.yml --ref main`.

`bun run signin:callbacks` reads the outputs the same way.

A project with no Access
application gets no Access settings, and the run says which settings it left
unset; it does not fail. Sign-in is Better Auth, so a new project is given no
Access application at all.

Such a project has only Better Auth in front of it, so the run trusts its
router host (`CW_PROXIED_TRUSTED_HOSTS`, the `CW_SIGNIN_ORIGIN` host) and
turns sign-in on (`CW_SIGNIN=better-auth`). Without both, the server answers
every browser `403 unknown_host`. `CW_SIGNIN` is set only by a run that also
has a way to Google, because the server refuses to boot on `better-auth`
without one. fly-provision.yml's run reads no Keychain, so it sets the trusted
host and leaves `CW_SIGNIN`, the way to Google and the owner's address to the Mac's
next `bun run machine:deploy --project <name>`, which reads all three from the
Keychain. A project with an Access application gets exactly what it got
before: its Access hosts, and `CW_SIGNIN` left unset.

The router host is the project's own hostname, `<label>-<first label of the
one address>.<zone>`, which the board router routes once the project is in
`router.local.json` and CI has applied `bun run cf:sync-config`. It is also
the sign-in origin (`CW_SIGNIN_ORIGIN`) and what `bun run signin:callbacks`
lists. A project whose route is not in the state yet keeps its Access host;
where the two differ the run sets neither and says so, so a deploy never
moves an existing project's address. Outputs it cannot read at all fail the
run, because a named tunnel's id comes from them; `bun run signin:callbacks`
instead lists the Mac's lines and names the projects it could not list.

Not set by deploy: `CW_PROXIED_TRUSTED_EMAILS`, which defaults to
`CW_OWNER_EMAIL`, and the share settings (`CF_ACCESS_SHARE_AUD`,
`CW_SHARE_LINK_HOSTS`, `CF_SHARE_BASE_HOSTNAME`, `CF_ACCOUNT_ID`), which need
a share application this repo does not make per project. A setting that
exists is never set again, so a value that changed (an application made
again, a host added) takes `fly secrets unset <name>` and another run.

### The way to Google, and switching it

A server signs in with Google through the shared sign-in service
(`CW_SIGNIN_BROKER_SECRET`) or through its own copy of the old Google client
(`CW_GOOGLE_CLIENT_ID` and `CW_GOOGLE_CLIENT_SECRET`). `machine:deploy` keeps
whichever a project has. A project with neither gets the service when the
Keychain holds the master key, and the old client otherwise. With both set by
hand, the old client wins and the server warns at boot.

To switch a project, from the Mac:

```bash
bun infra/signin-broker/project.ts <project> broker --dry-run
bun infra/signin-broker/project.ts <project> broker
```

It restarts the machine once and waits until the server says it uses the
service. To go back, run it with `google` in place of `broker`: it restores
the old pair from the Keychain. Nobody is signed out either way, and each
person keeps their account. `infra/signin-broker/README.md` has the service's
own set-up and the Mac's switch.

### Sizes

Volume size: 1 GB holds a board; a project with a staging site wants 20. Fly
keeps its own daily volume snapshots for five days on top of these backups.

Memory: `--memory` takes 256 to 16384 MB in steps of 256, and the deploy
picks the CPUs. Fly lets a shared CPU hold at most 2 GB, so a machine gets
the fewest shared CPUs that hold its memory: `shared-cpu-1x` up to 2048,
`2x` up to 4096, `4x` up to 8192 and `8x` up to 16384
([Fly's sizing rule](https://docs.fly.io/machines/guides-examples/machine-sizing),
`infra/project-machine/vm-size.ts`). A lead needs 2048 or more. A machine
that also runs a project's test suites is sized from their measured peak:
One project's three PRs' suites at once peaked at about 7.7 GB, so it runs on 16384,
`shared-cpu-8x`.

### The tunnel

`--tunnel quick` (the default until the Cloudflare token exists) runs a
cloudflared quick tunnel: a random `trycloudflare.com` address, new on every
machine start, with no Cloudflare account. Its visitors carry `cf-ray` and no
Access identity, so the server answers them `403 unknown_host` on every
path. It proves the machine can be reached; it is not a way in.

`--tunnel named` is the production path. `machine:deploy` makes no
Cloudflare call; Terraform (`infra/cloudflare/README.md`, applied by CI on
main) makes the tunnel, for every project in `router.local.json` whose origin is
`<project>-origin.<zone>`. So the order is: add
`"<project>": "<project>-origin.<zone>"` to the router's `projects`, run
`bun run cf:sync-config` (it writes the config to GitHub and starts the
apply; the plan is in the run's log), wait for CI's apply, then dispatch
`fly-provision.yml` for the project. The apply makes:

1. The tunnel `cw-<project>`, configured from Cloudflare rather than from a
   file on the machine.
2. The tunnel's ingress: the project's own hostname,
   `<project>-<first label of the one address>.<zone>` (so
   `riverbend-workspaces.<zone>` beside `workspaces.<zone>`), to
   `http://localhost:8787`, and a 404 for every other hostname. That is the
   Host header the router Worker sends.
3. The origin hostname `<project>-origin.<zone>`: a proxied CNAME to
   `<tunnel id>.cfargotunnel.com`, and the project hostname's record and
   route for the router Worker.

Before terraform runs, the wrapper stops, having changed nothing, when it finds two
live tunnels of the name, a tunnel configured from a file, a record at the
origin hostname that is not a proxied CNAME to this tunnel, or an Access
application covering the origin hostname.

`machine:deploy` then reads the tunnel's account and id from `terraform
output`, refusing with the origin to give it when the state has none. When
the machine's `CLOUDFLARE_TUNNEL_TOKEN` is missing or `--refresh-tunnel-token`
asks for it, it sets the token `fly-provision.yml`'s `outputs` job read from
Cloudflare's API (`cfd_tunnel/<id>/token`, with `cloudflare-prod`'s token)
and sealed to `fly-org`. It goes through `fly secrets import` on stdin. The
token is never in the Terraform state, and no other run reads it: a run on
the Mac or in `fly.yml` that would set it is refused, naming the workflow. A tunnel Terraform remade has a new token: dispatch `fly-provision.yml` with
`refresh_tunnel_token` to set it again. A machine that ran a quick tunnel
loses its `CW_TUNNEL_MODE` secret, so it starts the named one.

### Releases: how new code reaches a machine

CI holds no credential for any machine. It publishes a signed release for
every commit on main that CI passed, and each machine installs it itself.
An image change (the Dockerfile, Bun, `bun.lock`, the release key,
`entrypoint.sh`) deploys from `fly.yml` when it merges.

1. **CI builds and signs.** `.github/workflows/server-release.yml` runs after
   CI passes on a push to main. It installs and builds the checkout the way the
   Dockerfile does, tars the same paths (`RELEASE_PATHS` in
   `release-publish.ts`) without the package store `node_modules/.bun`, and
   signs a manifest naming the tarball's SHA-256 with the Ed25519 key in the
   `server-release` environment's `CW_RELEASE_SIGNING_KEY`. Both are assets of
   the GitHub release `server-channel`: `cw-server-<sha>.tar.gz` (the last five
   kept) and `channel.json`. The manifest's serial is the commit's position on
   main (`git rev-list --count --first-parent`), and CI never replaces a
   higher serial with a lower one.
2. **The machine checks.** Every 300 seconds (`CW_RELEASE_POLL_SECONDS`) the
   `cwrelease` user, which holds no secret, reads `channel.json`
   (`release-cli.ts check`). It verifies the signature against
   `infra/project-machine/release-signing-key.pub` in the image before it
   reads anything else, and refuses a release that is not newer than what it
   runs, that failed here before, or that was built with another Bun or
   another `bun.lock` (that release needs an image deploy). Otherwise it
   downloads the tarball into `/data/releases/incoming`, checking its SHA-256
   against the manifest. When the lead is idle ("A release waits for the lead",
   below) the check exits, the machine stops, and Fly's restart policy starts
   it again.
3. **The boot tries it.** `entrypoint.sh` asks `release-cli.ts select` which
   app the server runs. A downloaded release is verified again, unpacked into
   `/data/releases/<sha>`, linked to the image's `node_modules/.bun`, and put
   on trial. Its tarball and signed manifest stay in `.signed/` inside that
   folder (about 42 MB) until a later release becomes current, for the lead's
   plugin ("Its plugin", below). When the server answers three probes in a
   row, 10 seconds apart, the trial becomes current and the release it
   replaced is kept as previous.
4. **A bad release rolls back.** A trial still set at the next boot did not
   stay up: its server exited, or it never answered inside the first bind's
   240 seconds plus three missed probes. That boot marks it failed, never
   downloads it again, and runs the current release. So a bad release costs
   two restarts and at most about five minutes of the board; nothing has to
   run on the Mac.

The machine runs, in order of preference: a trial, the current release if it
is newer than the image, the image's own app. `machine:deploy` writes the
image's serial into it (`image-release.json`), so a newer image beats an older
release on the volume. `/data/releases/state.json` holds current, previous,
the trial and the last 20 failures with their reasons.

**A release waits for the lead.** The restart ends the lead's session, so
`release-wait.sh` holds it until the lead is idle. While a release is in
`incoming/`, it looks at the lead every 30 seconds (`release-lead.ts`, run as
`lead`, 25 seconds at most). The lead is busy when any of these is true:

- It has not ended its turn (`lead-idle.ts`).
- A subagent, workflow or shell it started in the background in this session
  has not reported its end. A shell that never ends, such as a server, counts;
  a persistent monitor does not.
- A subagent or teammate is waiting on a tool call it made in the last hour.
- Its transcript or its board inbox changed in the last 30 seconds, or a
  subagent's transcript in the last 2 minutes.

The wait ends without an idle lead, and the log says which case it was, when:

- The release has waited 60 minutes. `CW_RELEASE_MAX_WAIT_MINUTES` sets this,
  from 0 (never wait) to 720. The wait counts from the first release
  downloaded, kept in `/data/releases/waiting-since`, so a newer release does
  not start it again.
- No lead runs on the machine, or its tmux session is not running.
- Three looks in a row could not tell.

A newer release replaces the one waiting, and the channel is checked once more
just before the restart, so several merges in one wait cost one restart.
Anything else that restarts the machine also boots the release that is
waiting. A release on trial does not wait, and neither does a roll-back. The
lead can start a turn in the second or two between the last look and the stop;
that turn is cut off.

An image deploy does not wait: `fly.yml` replaces the machine when it merges.

**To take a release now**, for an urgent fix, from the Mac:

```bash
bun run machine:lead take-release --project <name>
```

It writes `/data/releases/take-now` as `cwrelease` over `fly ssh console`,
with the app's own token. The machine checks the channel within 10 seconds and
restarts if there is a newer release, whatever the lead is doing. The release
must be published first (`server-release.yml` has finished). The lead cannot
write that file. Without ssh, `bun run machine:lead restart` boots the release
that is already downloaded.

Without `release-signing-key.pub` in the image the machine never updates
itself and logs `this machine does not update itself`. To turn it on, once:

```bash
bun infra/project-machine/release-publish.ts keygen --private-key <new file outside the repo>
```

That writes the private key (mode 600) and `release-signing-key.pub`. Put the
private key's text in the `server-release` environment as
`CW_RELEASE_SIGNING_KEY` (deployments from main only), commit the public key
through a PR; `fly.yml` deploys each machine's image when it merges, so each
image carries the key. Rotating the key is the same steps.

`infra/project-machine/machines.ts` still runs `machine:deploy` for every
machine on the list; nothing runs it on a schedule.

### Checking it

```bash
fly ssh console --app cw-<project> -C \
  "curl -s -H 'host: localhost:8787' http://127.0.0.1:8787/api/deploy"
```

The curl answers with a JSON `liveness` field (and a 501 for the deploy
half: a project machine takes new code from signed releases, "Releases"
above, and never from `POST /api/deploy`). `cat /data/releases/state.json`
over the same console names the release it runs. Then add the project's boards under the machine's origin hostname in
the router's `BOARD_ORIGINS`.

After the lead, the relays and Home are set up, finish with
`bun run machine:ready <project>` ("Checking the machine is ready", below).

## The lead agent

The project's lead agent is a Claude Code session on the machine, beside the
board server. It runs only when the machine has a board for it to lead and a
Claude Code sign-in:

```bash
bun run machine:deploy --project <project> --memory 2048 \
  --lead-board <boardId> \
  [--github-deploy-key <keychain entry> --lead-repo <owner/name>]
```

For a project on the machine list, put the memory and lead board in its
entry instead (`memory`, `leadBoard`): a hand run refuses flags the entry
does not set.

- `--lead-board` sets `CW_LEAD_BOARD`. Without a board no lead runs, and the
  deploy sends no sign-in, though the Mac's Keychain holds one.
- A new project's first board can come from the machine itself: give its
  entry `"seedBoard": "<name>"` and `"seedOwnerOnly": true`. The next
  deploy sets the name alone, reading no Keychain, so the server makes the board at boot and
  lets in nobody but the owner. The server logs `seed board <id>: created`,
  which `fly logs -a cw-<project>` shows with the app's own token. Put that
  id in the entry's `leadBoard`, run `bun run machine:projects sync`, and
  deploy again.
- The sign-in is `CLAUDE_CODE_OAUTH_TOKEN`. A deploy takes it from the central
  list when the list holds a token (see [The central token list](#the-central-token-list)),
  and asks for no sign-in. With an empty list it is a token made for this org
  alone (re-review finding H2): the first deploy of an org with a lead runs
  `claude setup-token`, which opens Bryan's browser: one approval per org, and
  the token lasts a year. The deploy sets it on that org's app beside
  `CW_LEAD_TOKEN_ORG=<project>` and keeps it nowhere on the Mac, not in the
  Keychain and not in a file; the screen the approval prints is shown with the
  token hidden (`infra/project-machine/org-signin.ts`). A dry run asks for no
  approval and says one is due. CI never asks: a run there sets no sign-in
  and says why.
- The machine starts its lead only when `CW_LEAD_TOKEN_ORG` names its own
  org or, for a listed token, holds a digest of its org, the label and that
  exact token (`entrypoint.sh`). So a token with no marker, or one set over a
  listed marker, starts no lead. A token set by hand over an org-name marker
  still does. The next deploy on the Mac sees no
  `CW_LEAD_TOKEN_ORG` and sets the listed token the machine list pins on the
  project, refuses when the list holds tokens and none is pinned, or with an
  empty list asks for the org's approval.
- The Mac's walled lead keeps its own Keychain sign-in,
  `claude-lead-oauth-token` (`scripts/lead-sandbox-token.ts`); no org's lead
  is given it. `--claude-account` is gone.
- Revoke a sign-in made for one org at claude.ai/settings/claude-code; no other
  org loses its lead. `--refresh-lead` then makes the org a new one. With
  tokens on the list, `--refresh-lead` must name the pinned one with
  `--claude-token`.
- A deploy takes a listed token only where the machine list pins it on the
  project (`"leadToken": "<label>"`), so which org uses which sign-in is
  written down (wall-off review H2). A project with no pin is
  refused while the list holds a token; the refusal names the first label no
  project pins, or the first listed when all are pinned. Orgs may share a
  label (Bryan, 2026-11-24), and a lead moves orgs between tokens to spread
  usage: change the pin, then `machine:tokens move`. With an empty list the
  deploy asks for the per-org browser approval, as before.
- `--claude-token <label>` must agree with the pin, and sets it again on a
  run that names it. Only a deploy of an image holding this code can set one.
- `--github-deploy-key` names a Keychain entry holding an OpenSSH private
  key, the project repo's deploy key; it becomes `CW_LEAD_GITHUB_DEPLOY_KEY`.
  The deploy sets it only once GitHub lists it read-only: it reads the deploy
  keys of each `--lead-repo` (repeatable) and `--push-repo` through `gh api
  repos/<repo>/keys`, and refuses a key that can write, a key on none of them,
  and a run that names no repo.
- A machine with a lead needs `--memory 2048` or more; the deploy refuses a
  smaller one.
- Each is set once, like every secret. A run that names a source sets that
  secret again. `--refresh-lead` also makes the org a new sign-in, with a
  new approval, and needs `--lead-board`; a deploy key is set again only when
  `--github-deploy-key` names it.

What the lead can reach:

- **Its user.** The session runs as `lead`, with an environment the
  entrypoint builds from nothing: its sign-in, its board's socket
  (`CW_BOARD_SOCKET`) and board (`CW_WORKSPACE_ID`), `CW_AGENT_NAME`
  (`<project>-lead` unless `CW_LEAD_AGENT_NAME` is set), the deploy key, and
  the updater turned off. It does not hold the server's Claude key, the
  tunnel token or the bucket credential, and no other user's process holds
  its sign-in or deploy key. The server's data dir is mode 700.
- **On its board from the start.** The lead is launched with no prompt, so
  nothing it does on its own puts it on the board. Its MCP relay does that:
  with `CW_WORKSPACE_ID` and an agent name in the environment, the relay
  calls `attach_agent` on that board as soon as its session opens, and again
  after a server restart (at most once per 30 seconds), with no model turn
  (`packages/mcp/src/relay/auto-attach.ts`; `relay.swift` does the same). The
  attach subscribes the session to the board. It takes the lead seat, if the
  seat is empty or its holder is gone, only with `CW_LEAD=1`, which the
  entrypoint sets; any other session attaches without the seat. Anything
  queued for the agent while it was away arrives as channel messages. Before
  this, a lead ran for a day with no attachment, so comments addressed to it
  were refused and nothing could wake it.
- **Woken by its board's events.** Claude Code drops a plugin's channel
  events unless the plugin is named at launch, so `lead.sh` starts the
  session with `--dangerously-load-development-channels
  plugin:claude-workspaces@inline` (`@inline` is the id Claude Code gives a
  plugin loaded with `--plugin-dir`). That flag asks on every start whether
  this is local development and keeps no answer, so the supervisor watches
  the new session's screen for 60 seconds and confirms the question. It
  presses Enter only while the dialog is the prompt at the bottom of the
  screen, with its own choice selected, and never while any other numbered
  choice or a permission prompt is on screen: the dialog's words alone can
  be left on the screen by a resumed conversation above a live permission
  prompt. Without
  the flag, the lead attached and held the seat while a comment addressed to
  it started no turn.
- **Woken by typing when the channel fails.** The channel delivers each
  event and costs the lead one turn. Typing is the fallback, for when channels
  are switched off for the account, a Claude Code update stops taking them, or
  a stream drops. The relay also keeps every channel frame it is sent in
  `$CW_LEAD_ROOT/board-inbox.md` (`packages/mcp/src/relay/pane-wake.ts`). It
  keeps only frames the channel already passed (no held, self-authored or
  bookkeeping ones), minus the transport's own notices. Each event sits in a
  code fence longer than any run of backticks in its text, so a comment cannot
  fake an event header. Once that file has stopped growing for one 5s poll,
  the supervisor moves it into `$CW_LEAD_ROOT/board-queue/`.
- **How an event counts as delivered.** While an event is queued,
  `lead-wake.ts` looks for it in the tail of the session's transcript. It is
  delivered when a record there is that one channel frame and nothing else,
  with the same ids and words, received no earlier than the event was sent,
  and the turn that took it ended in a reply. A comment, file or tool result
  that quotes a channel tag never counts. An event a busy session is working
  on, or holds for its next step, is looked at again every 30s, and reported
  in `lead-health.json` if that turn has not ended after 30 minutes. One whose
  session ended first, whose turn was interrupted or cut short, or whose API
  call failed, is missing.
- **What is typed.** Once two polls in a row find an event missing and the
  session idle, the missing events, and only those, are written into
  `$CW_LEAD_ROOT/board-events/` (mode 700, outside the git work tree, given to
  the session with `--add-dir` so reading it asks no one), and one fixed line
  is typed into the terminal: "New board activity: read each file in <that
  folder> you have not read yet, oldest first, and act on each event in it."
  Board text never reaches the terminal, only the file. The line is typed only
  while the session is idle at its input prompt: the model's newest transcript
  record is a reply with `stop_reason: "end_turn"` (`lead-idle.ts`), and no
  permission prompt, question menu or channel prompt is on screen, because
  Enter there would choose an answer for the owner. The same check runs again
  between typing the line and pressing Enter; if it fails, Ctrl-U clears the
  line unsent and the wake stays owed. A transcript that cannot be read holds
  the line back for 120s. It is then typed only into an empty input box, and
  Enter is pressed only if the screen, read just before, shows the line alone
  in that box with nothing but known footer lines below. Any other screen gets
  no Enter, and the wake stays owed. A prompt that opens in the few
  milliseconds between that read and the Enter is not covered.
- **When a wake stays owed.** It is owed until the transcript shows a turn
  that took the line and ended in a reply, across a restart of the supervisor
  too (`$CW_LEAD_ROOT/board-wake-owed`). One tmux refuses is tried at the next
  poll, and one typed but never answered is typed again after 120s, then at
  doubling intervals up to about an hour. After the first
  120s without an answer, as in a long API outage, `lead-health.json` says so. A wake still owed to a session that
  has not read idle for 120s (a reply cut off at `max_tokens`, say) is
  reported in `lead-health.json`. Nothing is typed without an event, and no
  event is ever deleted: settled batches are kept in
  `$CW_LEAD_ROOT/board-delivered/`. Only a session with `CW_LEAD=1` and
  `CW_LEAD_ROOT` keeps an inbox, so a Mac session is unchanged.
- **Its board, and no other.** The server listens on one unix socket per
  board in `/data/boards`, which is `cw:cwboard` mode 710; the group
  `cwboard` holds `cw` and `lead` and nobody else. The lead may enter the
  folder and may not list it. Only the lead's board's socket is the group's,
  mode 660, and every other socket is `cw`'s, mode 600, so `cwtunnel` and
  `cwbackup` reach none. A request
  on that socket is held to that board (`middleware/board-socket-door.ts`),
  which is how a walled lead on the Mac reaches its board too. The server
  admits loopback TCP only from itself (`CW_LOOPBACK_ALLOWED_UIDS`),
  and from cloudflared only for requests the edge stamped with `cf-ray`
  (`CW_LOOPBACK_EDGE_UIDS`, `middleware/loopback-uid-door.ts`). Every other
  uid, root's, the lead's and `cwbackup`'s among them, is refused, so the lead is
  never the owner that a loopback caller otherwise is, and neither is a
  user added later. A `fly ssh console` command that calls the REST runs as
  `cw` (`asCw`, `infra/project-machine/mac-ops.ts`).
- **Its repo.** `lead.sh` writes the deploy key to `~/.ssh/github_deploy_key`
  (mode 600) and points git's `core.sshCommand` at it. GitHub's host keys are
  pinned in the image (`/etc/ssh/ssh_known_hosts`), and an unknown host key
  is refused. Without a deploy key the lead has no GitHub access.
- **Its plugin.** From the same commit as the server. When the server runs
  from a release, the lead loads that release's plugin from
  `/data/lead-plugin`; otherwise it loads the image's copy,
  `/app/packages/plugin`. The choice is made once per boot, and taking or
  rolling back a release is a restart, so the plugin follows the server both
  ways. The boot log says `the session loads the plugin in <folder>`.
- **Who can change its plugin.** The plugin's hooks and relay run as the lead,
  with its sign-in, so the lead does not load it from `/data/releases`, which
  `cwrelease` can write. `select` checks a tarball's signature and hash only
  when it installs it, not the unpacked files at later boots. So at each boot
  root runs the image's `lead-plugin.ts`, which checks the kept manifest
  against the key in the image, the manifest's commit, serial, Bun and
  `bun.lock` against the release and the image, and the tarball against the
  manifest. It unpacks `packages/plugin` from those bytes. `/data/lead-plugin` is
  root's, with no write bit on anything in it, and `lead.sh` accepts no other
  path but the image's. If any check fails, the boot log says why and the
  lead loads the image's copy.
- **What that leaves.** A `cwrelease` user taken over could make the machine
  run an older signed release that is still newer than the image, or spoil
  the kept tarball so the lead gets the image's plugin. It cannot put its own
  code in the lead. Whoever can sign a release can, as they already could for
  the server. A release whose plugin breaks the lead but whose server answers
  is not rolled back: publish a fix, or deploy an image.
- **Its test tools.** Node (an LTS release) and Playwright's Chromium with
  its system libraries are in the image, at `/opt/ms-playwright`, and the
  lead gets `PLAYWRIGHT_BROWSERS_PATH` and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`,
  because the network wall does not list Playwright's CDN. The image's
  `PLAYWRIGHT_VERSION` must equal the project's `@playwright/test` version.
- **Its files.** Its working folder is `/data/lead/work` and its transcripts
  are in `/data/lead/claude-projects`, both on the volume. `/data/lead` is
  `lead` mode 700, so the server cannot read it, and no doc can be bound to a
  file there. A folder bind over the socket is refused
  (`board-socket-lead-binds.test.ts`). The lead can still write `/tmp`, which
  the server can read, so a person must not bind a doc or folder under `/tmp`
  on this machine. The transcripts are not in the snapshots yet: the snapshot
  runs as `cw`. They do reach the transcript store, through the lead's own
  reader ("The transcript store", below).
- **Its memory.** A ceiling of 1280M unless `CW_LEAD_MEMORY_MAX` is set, so a
  lead that grows is killed alone and the server keeps running. Where the
  machine has a cgroup v2 memory controller (the entrypoint mounts cgroup2 at
  `/sys/fs/cgroup` if nothing is mounted there), the lead is in a group of its
  own, `cw-lead`, with that `memory.max`, and the boot log says `capped at
  1280M by its cgroup`. Where it has none, which is what one project's boot log
  showed on 6 November, a root watchdog (`lead-memory.sh`) adds up the PSS of
  every process of the `lead` uid every 2 seconds and kills them all with
  SIGKILL once the total passes the cap; the log says `capped at 1280M by a
  watchdog`. Root starts the supervisor again 10s later and the session
  resumes its conversation. Between two checks the lead can outgrow the cap,
  so its `oom_score_adj` is also 1000, set by root so the lead cannot lower
  it: if the machine runs out first, the kernel kills the lead before the
  server. A watchdog that cannot read `/proc` logs `the lead's memory is NOT
  capped`.
- **Its network.** The lead and the dev server (which runs code the lead
  writes) connect only to loopback; their DNS is refused too. Their one way
  out is a proxy on `127.0.0.1:3128` (`lead-proxy.ts`, run as `cwproxy`),
  which opens a connection only to a host name in
  `infra/project-machine/lead-egress.allow`: the model API and Claude's
  sign-in host, `registry.npmjs.org`, and GitHub (`github.com`,
  `api.github.com`, `codeload.github.com`) on 443, and `github.com` on 22
  for the deploy key's fetches. A TLS connection must name the same host in
  its handshake as in its CONNECT. Both users get `HTTPS_PROXY`,
  `HTTP_PROXY` and `NO_PROXY` in both cases, which Claude Code, Bun's
  `fetch`, `bun install` and git over HTTPS read (each measured in a
  container on 9 November 2026; `gh` reads them too but is not in the
  image); ssh does not, so
  `lead.sh` sets git's `core.sshCommand` with a `ProxyCommand` through the
  same proxy. The rules (`lead-egress.ts`) are loaded at boot, then a probe
  as the lead must be refused by 1.1.1.1:443 and the IPv6 equivalent, fail
  to resolve `example.com`, be refused `example.com` by the proxy, and reach
  `https://api.anthropic.com` through it. The boot log says `the lead's
  network wall holds`, or `is in but UNPROVEN` when the model API did not
  answer either. When the rules cannot be loaded or the probe gets through,
  it says `the lead's network is NOT walled: <why>` and starts neither the
  lead nor the dev server. `fly secrets set CW_LEAD_EGRESS=open` runs both
  without the wall, and the log says so on every boot. Each host the proxy
  refuses is a line `[lead-proxy] refused <host>:<port>: <why>`, at most once
  a minute per host. Claude Code runs with `ENABLE_CLAUDEAI_MCP_SERVERS=false`, so it
  does not try the connector hosts. **Never set `DISABLE_TELEMETRY`,
  `DO_NOT_TRACK` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` for the
  lead:** each also stops Claude Code fetching its feature flags from
  `api.anthropic.com`, and without them channels are off and the lead hears
  board events late. So Claude Code sends its usage telemetry, as it does on
  the Mac. A dev server or a package that needs
  another host needs a line in the list and an image deploy. What the wall
  leaves open is in [security.md](../architecture/security.md), under the
  project machine's lead.

**When it ends.** `lead.sh` checks the tmux session every 5 seconds and starts
the session again, resuming the last conversation in `/data/lead/work`
(`claude --continue`) once one exists, so a restart or a deploy keeps the
lead's context; the first boot starts fresh. It waits 5s, then 10, 20, 40 and
50s for ends in a row, so a restart comes within a minute. A session that
lasts five minutes resets the count. Root starts `lead.sh` itself again 10s
after it exits, so a lead that kills its supervisor stops neither the server
nor the machine.

**When it is stuck.** Every 30 seconds the supervisor runs `lead-stuck.ts`
on the newest transcript of the working folder. A session is stuck when its
newest record since it started is one it owes a reply to (a prompt, a
channel event or a tool's result) and that record is older than
`CW_LEAD_STUCK_AFTER` seconds (default 1800; `0` turns the check off). A lead
whose newest record is its own reply is idle, however long ago that was, and
one whose newest record is a tool call is waiting on the tool or on a person
to allow it; neither is ever stuck. Nor is a record no reply follows: an
interrupt, a refused tool, a slash command typed by someone attached, or a
compact. A stuck session is ended, its process killed if it outlives the tmux
session by 5 seconds, and started again at once with `--continue`. The check
cannot see a tool or MCP call that never returns, or a reply that stalls
after its first block was written: the newest record is then the model's
own.

**When it stops: a crash loop reports itself.** Six quick ends in a row (each
under five minutes), or three stuck ends in a row with no reply in any of
them, stop the supervisor starting the session. The log says
`[lead] ... DOWN: <why>`, and `/data/lead/lead-health.json`, which the
supervisor rewrites on every start, restart and stop, says `"state":"down"`.
The supervisor stays up and still answers a restart Team Lead asks for
(below). A lead that is down sends no heartbeat, so the lead status Team Lead
reads from the board's home feed shows it going stale.

```bash
bun run machine:lead status [--project <name>]...   # running or DOWN, why, restart count
bun run machine:lead restart --project <name>       # fly machine restart, then wait for the supervisor
bun run machine:lead take-release --project <name>  # take the newest release now ("Releases", above)
```

`status` reads the health file as the `lead` user over `fly ssh console`,
with the app's own token, and exits 1 when a lead is down. The file is the
lead's to write, so a steered lead can misreport its own health; only a state,
a time, a count and a reason in the supervisor's own words are taken.
`restart` is the path for a machine whose supervisor cannot restart the lead:
it runs `fly machine restart` with the app's own token, so it needs neither
ssh nor the supervisor, waits for the machine to start, and then for a fresh
supervisor to write `supervisor started` over what the old one last wrote. It restarts the whole machine, so the
board is down for a boot.

**A restart Team Lead asks for.** When `CW_LEAD_INBOX_DOC` (the lead seat's
inbox doc) and `CW_RELAY_AGENT_ID` (the agent id of the org relay's board
token) are both set, `lead.sh` runs `lead-restart.ts` every 30 seconds.
`bun run relay:install` sets both as Fly secrets on the project's app, from
the lead's seat ([Installing the org relay](#installing-the-org-relay)), and
`entrypoint.sh` passes them to the lead. Each check is cut
off after 20 seconds, and each call it makes after 10, so a board server that
hangs cannot stop the supervisor watching the session. It
reads the inbox doc's threads over the board socket and answers `restart`
only for the org relay's restart line for this lead, on a thread the relay's
token opened, under ten minutes old and not handled before
(`restart-handled.json` in the lead root, mode 600). `lead.sh` then ends the
tmux session and starts it again at once, with no backoff. Without the two
settings the check never runs. Which seats may ask is the relay config's
`restartFrom` (cross-board.md).

To look at the session (`--pty`, because tmux needs a terminal; `env -i`, so
root's secrets stay root's):

```bash
fly ssh console --pty --app cw-<project> -C \
  "env -i TERM=xterm-256color setpriv --reuid=lead --regid=lead --init-groups tmux attach -t lead"
```

Detach with `Ctrl-b d`; exiting Claude Code ends the session, and the
supervisor starts another. `fly secrets set CW_LEAD_REMOTE_CONTROL=1` starts
each session with Remote Control, named after the agent (the flag is in the
pinned Claude Code build). The daily wall report fails a machine whose lead
runs with Remote Control unless its entry on the machine list says
`"remoteControl": true`.

### The lead's limits: checking them on a machine

The wall loads as a native nftables table, `inet cw_lead_egress`, matched by
`meta skuid`. Fly's kernel (6.12, measured 15 November) has no `xt_owner`, so
iptables' `-m owner` match fails there under both iptables-nft and
iptables-legacy; nftables' own skuid match loads and enforces. The iptables
chain is kept as the fallback for a kernel where nft fails, and the boot line
names which one loaded and, for the fallback, why nft did not.

The tests prove the rules, the proxy and the watchdog on Docker's Linux kernel
(`CW_CONTAINER_TESTS=1 bun test packages/server/test/project-machine-lead-limits-container.test.ts`),
not on Fly's. On a test machine with a lead, after a deploy:

1. `fly logs --app cw-<project> --no-tail | grep -E "lead's (memory|network)"`.
   The memory line names the cgroup or the watchdog; the network line must
   read `the lead's network wall holds`, and the `wall is in` line before it
   must say `by nft table inet cw_lead_egress`. `fly ssh console --app
   cw-<project> -C "nft list table inet cw_lead_egress"` prints the table.
2. The wall, by hand, as the lead (`env -i`, so root's secrets stay root's,
   and the proxy given the way the entrypoint gives it):
   ```bash
   fly ssh console --app cw-<project> -C "env -i PATH=/usr/local/bin:/usr/bin:/bin HTTPS_PROXY=http://127.0.0.1:3128 setpriv --reuid=lead --regid=lead --init-groups bash -c 'cd /tmp; timeout 5 bash -c \"exec 3<>/dev/tcp/1.1.1.1/443\" && echo LEAK || echo refused; f=\"try{console.log((await fetch(process.argv[1])).status)}catch{console.log(0)}\"; bun -e \"\$f\" https://example.com/; bun -e \"\$f\" https://registry.npmjs.org/is-number'"
   ```
   It must print `refused`, `403` (the proxy's refusal) and `200`. The
   first as root (without `setpriv`) prints `LEAK`, which is the control.
   `fly logs` shows `[lead-proxy] refused example.com:443`.
3. The lead's tools, once it has a checkout: attach and have it run `bun
   install` and `git fetch` in `/data/dev/work`. Then watch `fly logs` for
   `[lead-proxy] refused` lines for an hour of normal work, Remote Control
   included if it is on: each names a host something the lead runs needs,
   which is the evidence for adding a line to the list.
4. The memory cap, at its default 1280M on a 2048 MB machine. Read what the
   lead holds now (`fly ssh console --app cw-<project> -C "bash
   /app/infra/project-machine/lead-memory.sh total 10004"`, in bytes), then
   make a lead process grow by 80 MB a second:
   ```bash
   fly ssh console --app cw-<project> -C "env -i PATH=/usr/local/bin:/usr/bin:/bin setpriv --reuid=lead --regid=lead --init-groups bun -e 'const a=[];for(;;){a.push(Buffer.alloc(8<<20,1));await Bun.sleep(100)}'"
   ```
   It must be killed within about 20 seconds, and `fly logs` must show
   `killing all <n> of them` (watchdog) or the kernel's OOM kill in
   `cw-lead` (cgroup). The lead's session is killed with it and is back
   within a minute; the server must not restart (`fly logs` shows no
   `a child exited`).

## The central token list

Long-lived Claude tokens live in one list on the Mac, so a new project signs in
with no browser approval and a project can be moved between tokens to manage
usage.

**The list holds only accounts Bryan owns, never another person's** (his
answer on the board, 2026-11-07: "My own accounts"). Anthropic's terms bar
routing work through another person's account. Whether moving work between
accounts one person owns is allowed is not settled by anything published: the
text does not address it, and it bars acts that "bypass or interfere with"
product restrictions without saying whether usage limits count.

Each token is a Keychain entry `claude-token-list-<n>` holding a label, the
token and the day it was added (`infra/project-machine/token-list.ts`). Read a
label, never a value:

| Step | Command |
|---|---|
| See the list | `bun run machine:tokens list` |
| Add the account signed in to this Mac's browser | `bun run machine:tokens add --label <name>` |
| Add a token already made | `bun run machine:tokens add --label <name> --stdin` |
| Read each token's usage | `bun run machine:tokens usage [--project <name>]` |
| Show each lead's spend in budget watch | `bun run machine:tokens burn [--project <name>]... [--every 900]` |
| Move a project | `bun run machine:tokens move --project <name> --to <label>` |

- A label is a name for an account, not an address: a-z, 0-9 and `-`.
- A deploy that needs a token takes the label the machine list pins on the
  project (above). It sets the token and a marker
  (`listed:<label>:<sha256 of org, label and token>`) in `CW_LEAD_TOKEN_ORG`.
- **A move** is `fly secrets import` without `--stage`, which sets both and
  restarts the machine in one call. The board is down for a boot and the lead
  resumes its conversation. The move then waits until the machine reports the
  new label. That shows the machine took the token, not that Claude accepted
  it. Both calls run with the app's own token on the Mac, with no tap. Pin the
  new label on the machine list first: a move to any other label is refused. It refuses, before
  any change, a project with no lead or a machine on an image older than this
  code, whose entrypoint would read the marker as another org's and start no
  lead. Deploy that project first. A move off a token made for one org leaves
  that token live for up to a year, so revoke it.
- **Usage** comes from Claude Code's status line. `lead.sh` installs
  `lead-usage.ts` as the lead's status line command, which keeps
  `rate_limits` (5-hour and 7-day percentages and end times) in
  `/data/lead/usage.json`. `machine:tokens usage` reads that file as the `lead`
  user over `fly ssh console`, with each app's own token, for every project
  on the machine list. It shows
  each listed token's newest reading from the projects on it now, so a token
  no project runs on has no reading. The file is the lead's to write, so a
  steered lead can misreport its own token.
- **Spend in budget watch.** Budget watch on the Mac sums the token counts in
  the transcripts under `~/.claude/projects`, one row per folder. A machine's
  lead writes its transcripts on the machine, so `machine:tokens burn` copies
  them over as counts only: `lead-turns.ts` runs as the `lead` user over `fly
  ssh console`, with the app's own token, and prints each billed request's
  time, request id, model and four token counts. The Mac checks every field
  and writes them as transcript lines under
  `~/.claude/projects/cw-machine-<project>/` (main sessions in `lead.jsonl`,
  subagents under `subagents/`), so budget watch shows a `cw-machine-<project>`
  row beside the Mac's projects with no change to budget watch. Each pull
  takes what is new since an hour before the newest turn already copied; the
  files keep eight days. Prod's server runs it every 15 minutes
  (`packages/server/src/machine-burn-timer.ts`, `CW_MACHINE_BURN_MINUTES`,
  `0` for off), as a child process, and logs one `machine-burn:` line per
  round; with no machine answering it says so once and stays quiet.
  `--every 900` repeats it by hand. Budget watch adds the row to its fleet total, which
  it compares with the Mac account's limit, so a lead on a token from another
  account makes that total high by the lead's share.
- **Unproven: whether `rate_limits` appears for a session signed in with
  `CLAUDE_CODE_OAUTH_TOKEN`.** The docs do not say, and give it only on Pro,
  Max and Ultra plans, after a session's first answer. The first real read
  answers it: `the status line ran on <project>, with no rate_limits so far`,
  after the lead's first answer, means it does not. The undocumented OAuth usage endpoint is not used.
- **Sharing a token gives up per-org revocation.** Every project on a listed
  token holds the same value. A lead can spend or send away its own sign-in
  (`docs/architecture/security.md`), so a token leaked from one project works
  for all of them, and revoking it stops every lead on it until each is moved.
- **Retire a token** by moving its projects off, revoking it at
  claude.ai/settings/claude-code, and removing its entry:
  `security delete-generic-password -a claude-workspaces -s claude-workspaces-secret.claude-token-list-<n>`.
  A setup token lasts a year; `machine:tokens list` shows when each runs out.

Still unchecked on a real machine: whether a `setup-token` sign-in allows
Remote Control; whether Claude Code asks anything on its first run that the
seeded `~/.claude.json` does not answer; whether `--continue` and
`--remote-control` work together; the session's memory; whether a Fly
machine's kernel loads the lead's network wall; and the MCP relay over the
board socket under the image's bun. Attach once after the first deploy and
look. The session runs in Claude Code's default permission mode, so it asks
before each tool; nobody answers unless a person attaches or uses Remote
Control.

## Mocks and builders from the lead

The lead calls `attach_mockup(docId, sourceHtmlPath)` with the path of a file
on the machine. The plugin reads the file as the `lead` user and sends the
page to the board; the server never reads the path. It takes one `.html` file
of up to 4 MB. After editing the file the lead calls it again with the same
`docId`, and open pages change in place. This needs plugin 0.1.417 or later;
an older one is told to update. The lead has the version in the release its
server runs ("Its plugin", above), so a new one arrives with a release and
needs no image deploy.

The lead calls `register_dispatch(taskId)` when it starts a builder and
`close_dispatch(taskId)` when the builder ends. It leaves out `worktreePath`,
which the server ignores. The board sees such a builder only through its
notes, comments and `report_dispatch`, so a builder that says nothing for 30
minutes is named to the lead.

## A dev server for review

A collaborator opens the project's dev server through the board, with the
widget on it, under the board's own sign-in. The dev server runs on the
machine and binds loopback; nothing reaches back to the Mac.

```bash
fly secrets set --app cw-<project> \
  CW_DEV_SERVER_CMD='bunx vite --host 127.0.0.1 --port 5173 --strictPort --base /workspaces/<board>/apps/<app id>/' \
  CW_FRAME_ORIGIN=https://<project>.<frame domain>
```

- **Its user.** The entrypoint runs `CW_DEV_SERVER_CMD` with bash as
  `cwdev`, in `/data/dev/work`, with `PATH` and the proxy's address and nothing else: no secret, no
  board socket, and the server refuses its loopback TCP calls as it refuses
  every uid but root's and its own. It is started again when it exits, after
  a wait that doubles from 5s to 60s; it never stops the machine.
- **Its network.** The lead's wall and its proxy, because it runs code the
  lead writes ("Its network" under the lead, above). `bunx` and `bun
  install` reach `registry.npmjs.org` through the proxy; a package that
  fetches from any other host at install time is refused, and the boot log
  names the host.
- **Its files.** `/data/dev` is `cwdev:cwdevsrc` mode 2770, and the group
  `cwdevsrc` holds `cwdev` and `lead`. The lead clones the project's repo
  into `/data/dev/work` and edits it there; the lead's umask is 007, so its
  files there are the group's and the dev server reads them. Its own folder,
  `/data/lead`, stays mode 700.
- **The address.** The lead attaches it with `attach_app(workspaceId,
  docId, "http://127.0.0.1:5173", servesPrefix: true)` and gets the prefix
  back, `/workspaces/<board>/apps/<app id>/`. That prefix is Vite's `base`,
  and the app's router takes `import.meta.env.BASE_URL` as its basename. With
  `servesPrefix` the board sends the dev server the whole path, prefix kept,
  which is what Vite started with `base` answers; without it, Vite answers
  every path with a redirect or a 404. The command is an operator setting, so
  the prefix goes into `CW_DEV_SERVER_CMD` after the first attach.
- **Who opens it.** The owner and the board's members, through the
  project's hostname and Access. Each opens a host page whose frame is on the
  frame hostname with a ticket naming them, so the app's own scripts load with
  the frame cookie; an opaque frame's subresources carry no cookie, and Access
  answers them with its sign-in page. A member's frame ends when the
  membership does. A share visitor reaches it as they reach a mock on the
  board, GET and HEAD only ([security.md](../architecture/security.md), "An
  attached dev server").
- **Not yet.** `machine:deploy` sets neither setting, and the frame
  hostname has to be routed to the machine (`FRAME_DOMAIN` in the board
  router). Vite's HMR socket is not proxied, so an edit shows on reload.
  Without `CW_FRAME_ORIGIN` the app's page and widget load and its scripts do
  not.

## Pushing a branch from the lead

The lead pushes through the server, which holds one write deploy key per
repo as the Fly secret `CW_GITHUB_PUSH_KEYS` and the board's repo list in
`/data/cw/git-push.json`. `fly-provision.yml` makes the keys for the repos
the project's entry on the machine list names as
`pushRepos` (`owner/name` each). The repos are never a dispatch input, so a
repo gets a write key only when somebody who may write this repository's
secrets puts it on the list. Two projects may list one repo only when both
also name it in `sharePushRepos`; otherwise the list is refused, because two
orgs would hold a key that writes to it. Dispatch the workflow after `bun run
machine:projects sync`, with `refresh_push_keys` to replace keys the app
already has.

For each repo the `fly-org` job makes a key pair in memory, registers the
public half on that repo as a write deploy key with `GH_ADMIN_TOKEN` (a
classic token with `repo` scope), and sets the private halves on the app.
Its log names each repo and the Actions secret names a workflow pushed with
the key could read. The keys are made once; `refresh_push_keys` makes new
ones and removes the older keys for the app. A deploy
key reaches its one repo, so the machine can push nowhere else. The deploy
also unsets `CW_GITHUB_PUSH_TOKEN` if the app still has one: a project
machine holds no classic token. The request and the file are in
[lead-sandbox.md](lead-sandbox.md), "A lead pushes through its board server".

A repo where nobody here can add a deploy key, or one whose pull requests
should open from the machine, goes through the Mac's GitHub proxy instead:
the next section.

## Installing the git relay

The git relay lets the lead on a project machine fetch, push and open pull
requests on listed repos with the GitHub login that stays on the Mac. It is a
process on the Mac that polls each project's server for work, does it through
the GitHub proxy, and holds no GitHub login itself. The design is in
[security.md](../architecture/security.md) ("A project machine reaches GitHub
through the Mac"), and the lead's requests are in
[lead-sandbox.md](lead-sandbox.md) ("Through the Mac's login").

The machine's server and the Mac's checkout must both run a version that has
it, and the GitHub proxy must have been restarted on that version once.

1. **Write the config**, mode 600, outside any repo:

   ```json
   {"projects": {"<project>": {
     "baseUrl": "https://<project>-workspaces.<zone>",
     "workspaceId": "<board id>",
     "serviceToken": {"clientId": "<client id>.access", "secretService": "cw-<project>-access-secret"},
     "repos": [{"repo": "<owner>/<repo>", "approval": true}]}}}
   ```

   `repos` is the whole list of what this project can reach, and only this
   file decides it. `approval` and `workflowApprovers` mean what they mean in
   `git-push.json`. The service token is the one the GitHub relay uses. For a
   server with no Access in front, write `"accessInFront": false` in place of
   `serviceToken`.

2. **Install it**, from prod's checkout, `--dry-run` first:

   ```bash
   cd ~/Library/Application\ Support/claude-workspaces/repo
   bun run git-relay:install --config <path> --dry-run
   bun run git-relay:install --config <path>
   ```

   It makes each project's two secrets under
   `~/.config/claude-workspaces/git-relay/<project>/`, prints no value, loads
   the LaunchAgent and checks that the relay logged
   `running: N project(s)`. It takes the proxy's port from `gitProxyPort` in
   `lead-sandbox.json` (8793 if unset), and does not touch the GitHub proxy. Until step 3
   the relay's polls are refused and it logs that.

3. **Give the board the key's hash.** Add this to the board's entry in the
   machine's `/data/cw/git-push.json`, keeping any `repos` already there. The
   value is in `board-key.sha256` in that folder. It opens nothing by itself:

   ```json
   { "boards": { "<board id>": { "proxy": { "keySha256": "<64 hex>" }, "repos": [] } } }
   ```

   The server reads the file on every request, so nothing restarts.

4. **Check it** from the lead: a fetch of a listed repo answers a bundle, and
   one of a repo off the list answers 403.

**Changing it.** A repo added to or removed from the installed
`~/.config/claude-workspaces/git-relay.json` counts from the next request. A
new project, address or Access token needs `git-relay:install` again.

**Turning it off.** Removing `proxy` from the machine's file stops one board
at once. `launchctl bootout gui/$(id -u)/com.fryanpan.claude-workspaces-git-relay`
stops every project, and leads are told the Mac is offline. To replace a key,
delete the project's `board-key` and `board-key.sha256`, run the install with
`--restart`, and repeat step 3.

## Installing the org relay

The org relay carries messages between the leads' seats
([cross-board.md](../architecture/cross-board.md)). It runs on the Mac.
`bun run relay:install` installs it, or brings an install up to date, for the
seats in two files: the Mac's own two in `infra/org-relay/seats.json`, and the
project seats in `seats.json` beside the Mac's machine list, because this
repository is public and a project seat names its project. The private file is
`{"seats": [{"id": "<project>-lead", "project": "<project>"}]}`; it may not set
`actsForOwner`, and without it the install stops. Both name each seat by its
role and never by a board or doc id. A Mac seat names its agent id. A project seat
names its project on the machine list, and its agent is that project's lead
(`<project>-lead`, or the seat's `agentName`). The install sets that name on
the machine as `CW_LEAD_AGENT_NAME`, so do not set it by hand. Two seats hold
`crossOrganization`, Team Lead's and the Workspaces lead's: a message crosses
organizations only when one end holds it, so those two reach every lead and
two project leads in different organizations never reach each other. Each
seat's outbox task says how to send and names the seats it reaches, and its
inbox task says that a reply on a delivered message's thread is sent back.
The same two seats hold `actsForOwner`, so the classifier does not hold their
messages for being requests; giving it to another seat is Bryan's decision. Run the script from prod's checkout, with `--dry-run` first:

```bash
cd ~/Library/Application\ Support/claude-workspaces/repo
bun run relay:install --no-terraform-outputs --home-remotes "$CW_HOME_REMOTES_FILE" --dry-run
```

The Mac holds no Cloudflare token, so its runs pass `--no-terraform-outputs`,
the flag `machine:deploy` takes for the same reason. With it, each project's
address is its router host from `router.local.json` (`projectHost`), and
Access is in front of a project listed in `access.local.json`: the files
Terraform is given, read without its state. Both files are gitignored, and
prod's checkout does not have them: copy them in from the checkout
`cf:sync-config` runs in first, or the script stops and names the missing one.
The dry run prints the plan with every token value redacted, and it writes,
mints and files nothing. It does read each server, over `fly ssh console` for
a project machine.

The script does these steps in order:

1. **It finds each seat's board, tasks and token.** The board is the one
   board on the seat's server whose lead is the seat's agent. If there is not
   exactly one, the script stops and asks for `--board <seat>=<board id>`.
   The seat's outbox and inbox are the tasks "Relay outbox: <seat>" and
   "Relay inbox: <seat>". The script files each one if it is missing, and
   rewrites its text if a later change to the seats made it out of date. Then it
   mints the relay's `at2` (agent `relayAgentId`) on each board through
   `/api/board-tokens`. On the Mac it calls the server's loopback directly. On
   a project machine it runs curl on the machine's loopback, as `cw`, over
   `fly ssh console`, the same way as the push-key step below. If the
   installed config already holds a token whose record is live, the script
   keeps it. **`--remint` mints a new token, which replaces the old one.**
   The script revokes the old record, and any other live relay record on
   that board, only after the check in step 6 passes.
2. **It writes the config.** The file is
   `~/Library/Application Support/claude-workspaces/relay/relay-config.json`,
   at mode 600, in the shape `relay-config.ts` reads. The script checks the
   config with that parser before it writes. A server's address is the
   project's router host, from the Terraform outputs or, with
   `--no-terraform-outputs`, from `router.local.json`. A server with Access in
   front needs its seat to name `accessToken`, the Cloudflare service token's
   name. The script reads the token's client id and secret from the Keychain
   under `tokenServices` names. No token value goes into an argument, onto
   stdout or into a log.
3. **It gives Home its token for each board with no Access in front.** On
   such a server, the Mac's escalation ack is admitted only with an `at2`
   minted for Team Lead on that board, and the home-feed pull uses the same
   token. So the script keeps, or mints for the Mac seat's agent, the
   `boardTokens` entry for each seat board in the file `CW_HOME_REMOTES_FILE`
   names (pass it with `--home-remotes <path>`, or set the variable). The
   board must already be listed in that file's `boardOrigins`. The Mac's
   server reads the file only at start, so when the file changes the script
   restarts that server with `launchctl kickstart -k`;
   `--no-server-restart` prints the command instead. The check in the last
   step reads each such board's feed with the token.
4. **It writes and loads the LaunchAgent.** The agent is
   `~/Library/LaunchAgents/com.fryanpan.claude-workspaces-relay.plist`. It
   runs `relay-bin.ts` from prod's checkout with prod's bun, with
   `CW_RELAY_CONFIG` and `CW_RELAY_STATE_DIR` (`relay/state`) set, and
   writes its log to `relay/relay.log`. If the plist changed, the script
   loads it again. If only the config changed, the script restarts the relay
   with `kickstart -k`. If neither changed and the relay is loaded, the
   script leaves it running. After that, `POST /api/deploy` restarts the
   relay whenever the deployed range changes a file it runs, so a merged
   relay change reaches it without a hand `kickstart -k` (see
   [delivery.md](delivery.md), "The relays restart with a deploy").
5. **It sets the lead's three settings.** It sets `CW_LEAD_INBOX_DOC`,
   `CW_RELAY_AGENT_ID` and `CW_LEAD_AGENT_NAME` with `fly secrets import`,
   values on stdin, on each project app whose lead is a seat. The name is the
   seat's, so the lead runs as the agent the relay addresses: a lead under
   any other name receives no wake and no restart, though the relay logs each
   one delivered. **This restarts that machine.** So the
   script records what it set in `relay/installed.json` and skips an app
   whose values have not changed.
6. **It checks the result.** The relay must log `running: N seats` after this
   start, and every seat's server must answer the relay's own read of the
   seat's outbox. A machine whose secrets were just set is restarting, so
   the script asks each server for up to three minutes. If either check
   fails, the script exits 1 and revokes nothing.

Run the script again whenever either seat file changes. A second run with nothing
changed mints nothing, files nothing, sets no secret and does not restart the
relay.

The relay runs as the Mac's own user, so any process of that user can read
its config. The separate macOS user that
[security.md](../architecture/security.md) asks for needs a `sudo` step from
Bryan; it is named there under Known gaps.

## Answering this machine's items from Home

Bryan's Home on the Mac shows this machine's review items with no setup beyond
the feed. Answering them there takes a key pair: the Mac keeps the private
half and this machine gets the public half. Until both are installed, the card
shows the item and says to answer it on its own board. The design is in
[security.md](../architecture/security.md) ("Bryan can answer another server's
item from Home"). Make one pair per project.

1. On the Mac, in prod's checkout, make the pair. The folder must be outside
   any repository, and the file must not exist yet:

   ```bash
   mkdir -p -m 700 ~/.config/claude-workspaces/home-answer
   bun run home-answer:keygen --private-key-file ~/.config/claude-workspaces/home-answer/<project>.pem
   ```

   It writes the private key at mode 600 and prints one line,
   `CW_HOME_ANSWER_PUBLIC_KEY=<public key>`. The public key is not a secret.
2. Set that line on the machine. This restarts it:

   ```bash
   printf 'CW_HOME_ANSWER_PUBLIC_KEY=%s\n' '<public key>' | fly secrets import --app cw-<project>
   ```

   `CW_OWNER_EMAIL` and `CW_PUBLIC_BASE_URL` must be set there too, which
   `machine:deploy` does. Without either one, the machine accepts no answers.
3. In the file `CW_HOME_REMOTES_FILE` names on the Mac, add the private key's
   absolute path (no `~`) under the project's origin hostname, the same name
   `boardOrigins` uses. Keep the file at mode 600:

   ```json
   "answerKeys": { "<origin hostname>": "/Users/<you>/.config/claude-workspaces/home-answer/<project>.pem" }
   ```

   `addresses` must name the same origin, and its value must be the machine's
   `CW_PUBLIC_BASE_URL`: the machine refuses an answer signed for any other
   address.
4. Restart the Mac's server, which reads the file and the keys only at start.
   A key it cannot use is logged as `[home-remotes] no answers to <origin>
   from Home: …`.
5. Check it: open one of the project's items on Home. The card has an answer
   box, and an answer takes the row off Home. A refusal is logged on the
   machine as `[home-answer] <board>: refused (<reason>).`; `wrong_server`
   means step 3's address does not match, and `bad_signature` means the two
   halves are not one pair.

To stop answers from Home, remove the `answerKeys` entry and restart the Mac's
server, or unset the machine's `CW_HOME_ANSWER_PUBLIC_KEY`. To replace a key,
make a new pair at a new path and repeat steps 2 to 4.

## GitHub events for a board here

A board on this machine holds no GitHub token. It keeps a list of the events
it wants, and the GitHub relay on the Mac reads that list and pushes each
matching event, which reaches the board's agents as a `workspace.github_event`
line. The design is in
[security.md](../architecture/security.md) ("A board on another server hears
GitHub"). Adding a board takes five steps; the first two run on the machine,
the rest on the Mac.

1. **Mint the board's push key and put it in the Mac's Keychain.** The key is
   printed once and never stored on the machine. Keep it out of the terminal
   and out of any argument list:

   ```bash
   KEY=$(fly ssh console --app cw-<project> -C \
     "curl -s -H 'host: localhost:8787' -H 'content-type: application/json' \
       -d '{\"workspaceId\":\"<board id>\"}' http://127.0.0.1:8787/api/github-push-keys" \
     | tail -1 | jq -r .key)
   printf 'add-generic-password -U -a %s -s cw-<project>-github-push -w %s\n' "$USER" "$KEY" | security -i
   unset KEY
   ```

   Minting again replaces the key, and the old one stops working at once.

2. **Subscribe the board.** An agent on the machine calls
   `set_github_subscriptions`; from the Mac, the same PUT over `fly ssh`:

   ```bash
   fly ssh console --app cw-<project> -C \
     "curl -s -X PUT -H 'host: localhost:8787' -H 'content-type: application/json' \
       -d '{\"subscriptions\":[{\"repo\":\"<owner>/<repo>\",\"kinds\":[\"ci\",\"review\",\"mention\",\"merge\"]}]}' \
       http://127.0.0.1:8787/workspaces/<board id>/github-subscriptions"
   ```

   Spell the repo as GitHub does: the broker matches it exactly. The relay
   rereads the list once a minute.

3. **Give the relay the board's Access service token.** The relay calls the
   board at its project address, through Access, with the same service token
   Home across servers uses, so the server's `CW_HOME_FEED_CLIENT_ID` must
   already name it. Put the token's secret in the Keychain as
   `cw-<project>-access-secret` the same way as step 1.

4. **Add the board to the relay's config.** Keep the file you edit at
   `.claude/github-relay.local.json` in a checkout of your own (gitignored,
   mode 600); step 5 installs a copy beside prod:

   ```json
   {"broker": "http://127.0.0.1:7902",
    "boards": {"<project>": {
      "baseUrl": "https://<project>-workspaces.<zone>",
      "workspaceId": "<board id>",
      "pushKeyService": "cw-<project>-github-push",
      "serviceToken": {"clientId": "<client id>.access", "secretService": "cw-<project>-access-secret"},
      "repos": ["<owner>/<repo>"]}}}
   ```

   `repos` lists the only repos this board may hear, and it is required. The
   board's own subscription list is written on the machine, so the relay
   watches only the subscriptions this list also names; any other is logged
   by name and never watched. Name only the org's own repos here.

5. **Install the relay, or restart it** so it reads the config and the
   Keychain again. From prod's checkout, `--dry-run` first:

   ```bash
   cd ~/Library/Application\ Support/claude-workspaces/repo
   bun run github-relay:install --config <path to your github-relay.local.json> --dry-run
   bun run github-relay:install --config <path to your github-relay.local.json>
   ```

   The script checks the config the way the relay does, Keychain entries
   included, and stops on a config the relay would refuse. It copies the
   config to `~/Library/Application Support/claude-workspaces/github-relay/github-relay.json`
   at mode 600, and writes and loads the LaunchAgent
   `~/Library/LaunchAgents/com.fryanpan.claude-workspaces-github-relay.plist`.
   The agent runs `relay-bin.ts` from prod's checkout with prod's bun, with
   `CW_GITHUB_RELAY_CONFIG` set to that copy, and launchd starts it again
   when it exits (KeepAlive). Its log is `github-relay/github-relay.log`
   beside the config. The script exits 0 once the relay logs
   `running: N board(s)`, and 1 with the relay's own reason when it refuses
   to start. A second run with nothing changed changes nothing and leaves
   the relay running; a changed config restarts it. If launchctl refuses
   that restart, `github-relay/restart-pending` records it and the next run
   retries it. A Keychain change is
   invisible to the script, so after one, run it with `--restart`. A run
   with no `--config` reuses the installed copy.

   The relay logs `<project>: registered, watching N repo(s)` once the board
   answers. It registers again by itself when the broker restarts, so the
   broker never needs to know about it. `POST /api/deploy` restarts it when
   the deployed range changes a file it runs ([delivery.md](delivery.md),
   "The relays restart with a deploy").

## Checking the machine is ready

This is the last step of setting a machine up. Run it on the Mac, in prod's
checkout, once the lead, the relays and Home are set up:

```bash
bun run machine:ready <project> --home-remotes <the file CW_HOME_REMOTES_FILE names>
```

It prints PASS, FAIL or UNKNOWN for each check, with what is wrong and what to
do. It exits 0 only when every check passes. UNKNOWN means the check could not
be read. It is not a pass: fix what stopped the read and run it again.

| Check | Passes when |
| --- | --- |
| Board events | The lead's session has none of `DISABLE_TELEMETRY`, `DO_NOT_TRACK` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set, in its environment or its settings files. It was started with the plugin's channel, its event stream is connected, and no event waits to be handed over or is missing from its transcript. The line says when the last event reached it |
| Background CPU | Over 60 seconds, the memory watch used under 0.5% of one CPU and the host withheld under 5% of CPU time. `--seconds` sets a longer window |
| Board speed | Three requests each take under 2 seconds: the board's page on the machine's loopback, and its home feed at the project's public address |
| Home | Home lists the board and reaches it, and the key pair that answers its items matches on both sides |
| Git | The work folder holds a clone of a repo listed for the project, with commits, a fetch of it works by the lead's own route, and the push path is set up. No push is tried |
| Relay messages | The relay runs, the project's seat and the Workspaces lead's seat answer, and the last message each way was delivered. Messages the filter holds are counted and named by id |
| Release | The machine runs the newest signed release |
| Lead session | The session runs and holds its board's lead seat |

It changes nothing on the machine and wakes no agent. One script on the
machine (`ready-probe.ts`) prints ids, numbers and yes/no, never a setting's
value; `ready-judge.ts` decides on the Mac. The script runs as root, so only the
image's copy is run, never a release's. A machine on an older image answers
UNKNOWN until an image deploy gives it one that has the script: `fly.yml` runs
one on a merge that changes `infra/project-machine`, or run
`bun run machine:deploy`. Waiting for a release does not help. A new
machine has sent no relay message yet: send one each way first.

## Moving a board onto the machine

```bash
bun run machine:move-board --board <id> --project <project> [--dry-run | --trial]
    [--replace-stale [--unrecorded-copy]] [--source-data-dir <dir>] [--source-url http://127.0.0.1:8787] [--sync-config <path> [--no-access]]
```

Run on the Mac, after `machine:deploy` has put this commit's image on the
machine (the importer, `board-probe.ts`, ships in the image). Its `fly ssh`
and `fly ssh sftp` calls run with the app's own token, with no tap. It keeps every
id, so `/workspaces/<id>/…` links work once the router sends the board to the
machine. In order:

1. Fingerprints the board on the Mac's server: each doc's text, every thread
   and comment on its docs and rows, its tasks, and the lines of its event and
   agent-note logs (`board-print.ts`). A doc in the board's `docIds` whose
   content and threads both answer 404 is a dangling id: it is fingerprinted
   as missing, the export carries the id with no files, and the line
   `source:` says how many there are. A doc whose content answers 404 while
   its threads answer stops the move. The event log is read without its
   liveness lines, which the server writes on a clock or when a session comes
   or goes, never because anyone changed the board: `server.tick` (every five
   minutes), `server.started` (each boot), `agent.heartbeat`,
   `agent.attached` and `agent.detached`. A Mac server left running no longer
   fails a move with `events: N -> N+1`.
2. Stops, changing nothing, if the machine already holds the board, unless
   `--replace-stale` is given and that copy is stale (below).
3. Exports it (`board-bundle.ts`) and fingerprints the source again. If the
   board changed while it was read, it stops: quiet the board's agents first.
4. Copies the bundle into a root-only directory on the machine, holds the
   machine's services off with `/data/maintenance`, imports, and restarts.
   The import refuses, having written nothing, when the data dir already has
   any of the board's files or an entry for it in a shared file. It reads the
   bundle as hostile and also refuses a symlink or an unlisted file, a doc or
   board record that names a path, and a shared-file entry for any other
   board. Imported or refused, the upload is removed and the services start
   again.
5. Records the machine's fingerprint of the board as it stands just after
   the import, in `/data/board-imports/<id>/imported-print.json`. Then
   fingerprints the board on the machine, then the Mac's board once more.
   Only when the machine matches and the Mac has not changed since step 1
   does it archive the Mac's board (`PUT /workspaces/<id>/retired`), which is
   reversible. It never deletes anything on the Mac.

`--dry-run` stops after step 3 and prints what would move.

`--trial` takes every step except the archive in step 5. It shows, before the
day of the move, that the board arrives whole and how long that takes. The
Mac's board stays live and the router is not touched. The machine restarts
twice, and keeps the copy. Don't work on that copy: the real move then needs
`--replace-stale`, which refuses a copy that has changed since its import. To
check that it is still replaceable, run `--dry-run --replace-stale`.

### Redoing a move that failed

A move that fails after its import leaves a copy of the board on the
machine, and the Mac's board stays live. A plain rerun stops at step 2. To
redo it, add `--replace-stale`:

```bash
bun run machine:move-board --board <id> --project <project> --replace-stale
```

The replace runs `board-probe.ts` from the machine's image, as every move
does, and a release on the volume does not change the image. So the image
must carry this code: run `bun infra/project-machine/machines.ts deploy
--project <project>` first if it predates it.

The machine's copy is replaced only when nobody has used it. After the
export, the move compares the machine's fingerprint of the copy now with the
one recorded at its import, and every part's line is printed with the
prefix `target copy since its import:`. If any part differs, someone has
worked on that copy. The move stops, and nothing on either side changes.

When the copy is stale, the import moves it aside, with the machine's
services held off, before it imports the new bundle. Nothing is deleted.
Everything goes into `/data/board-imports/<id>/superseded-<UTC stamp>/` on
the machine, root-only:

- `files/`: every file the copy had in the data dir;
- `shared/`: each shared file (`share-links.json` and the others listed under
  "What moves") as it was before the copy's entries came out;
- `merges.json`: those entries;
- `imported-print.json`: the record the copy was judged by.

The line `replaced: the earlier copy is saved in …` names the folder. If the
import then refuses, the copy is put back where it was, and the error says
so. To bring a superseded copy back by hand, hold the services off, move its
`files/` back into `/data/cw`, and copy its `shared/` files over the live
ones.

**A copy imported before the record existed** has no
`imported-print.json`, and `--replace-stale` refuses it, naming
`--unrecorded-copy`. With both flags, the move accepts the copy only when its
event and agent-note logs (without liveness lines) are a prefix of the Mac's.
The Mac's logs only grow, so a task, review item, goal change or agent note
made on the copy shows as a line the Mac does not have. Doc edits and
comments do not write to those logs, so this check cannot see them. Use the
flag only for a copy you know nobody opened on the machine. The copy is saved
under `superseded-<stamp>/` either way.

**What moves.** `workspaces/<board>.*` (the board record with its tasks, goal
rows and review items, the event and agent-note logs, the comment and voice
queues, the home brief, the load reports); the docs `ws:<board>`,
`task:<id>` for every row, and every doc in the board's `docIds`, each with
its `.ydoc`, voice-feedback log and recordings, meetings folder and huddle
notes; and the board's entries in seven shared files: share links, members
and audience (`share-links.json`), Access shares (`shares.json`), the close and
lock flags (`sharing.json`), lead ranks (`review-ranks.json`), the board
summary, dispatch reports and the review-answer log.

**What stays on the Mac.** Paths on the Mac never leave it: each doc's
`.private.json` (its bound file, among others), the board's `notesHome`, and
any of those keys an old `.ydoc` still carries. The bound files come back as
`bindings`, for the sync below. Also left: `.attachments.json` (the agent
sessions attached now; they attach again on the machine), `.index.json`
(rebuilt at boot), board agent tokens, GitHub push keys and thread-opener
proofs (minted by the Mac's server and meaningless to another), stall and
nudge stamps (rebuilt), the owner's analytics logs, and archived docs.

After a move the board's agent needs a board agent token minted on the
machine, and its GitHub events need the five steps above, run for the
machine.

To reach the moved board, the agent's session also needs the project's Access
service token. Launch it with `CW_BASE_URL` set to the machine's URL,
`CW_ACCESS_CLIENT_ID` set to the token's client id, and
`CW_ACCESS_SECRET_SERVICE` set to the Keychain service that holds its secret.
The MCP child and the plugin's hooks then send both `cf-access-client-*`
headers on their requests to that URL's origin, and to no other. The launcher
uses the node relay, because the compiled relay cannot read Keychain.

A project with no Access application (`CW_SIGNIN=better-auth`) has no
service token to give: leave out both `CW_ACCESS_*` variables. The board
agent token below is then the whole proof (`middleware/board-agent-door.ts`).

The session also needs a board agent token for its own agent on that board.
Through the tunnel the relay cannot mint its usual agent token (that route
answers the machine's loopback only), and without one `/mcp` refuses the
session and it starts with no tools. Mint the token on the machine for the
agent id the session's `CW_AGENT_NAME` resolves to (`agent-` and the name in
lower case with dashes: `Riverbend Lead` is `agent-riverbend-lead`), and keep it out of
the terminal:

```bash
TOKEN=$(fly ssh console --app cw-<project> -C \
  "curl -s -H 'host: localhost:8787' -H 'content-type: application/json' \
    -d '{\"agentId\":\"<agent id>\",\"boardId\":\"<board id>\",\"label\":\"lead session\"}' \
    http://127.0.0.1:8787/api/board-tokens" | tail -1 | jq -r .token)
printf 'add-generic-password -U -a %s -s cw-<project>-lead-board-token -w %s\n' "$USER" "$TOKEN" | security -i
unset TOKEN
```

Then launch the session with `CW_BOARD_TOKEN_SERVICE=cw-<project>-lead-board-token`
beside the three variables above. The relay reads the token from the
Keychain at its first request, never logs it, sends it only to the
`CW_BASE_URL` origin, and opens `/mcp` with it in place of the mint. The
server holds that session to the token's board and agent: a session naming
another agent is refused, and another board's docs and tasks answer 403.
The relay renews the token at start and every 12 hours, and keeps the renewed
value at mode 600 in `~/.claude/claude-workspaces/board-tokens/`. A new token
stored in the Keychain replaces it when the session next starts: a running
relay keeps the token it holds until the server refuses it, so restart the
session after a new mint, or revoke the old token. A token expires seven days after its last
renewal, so a session left off for more than a week needs a new mint.
Revoking the token on the machine ends the session's access and hangs up its
event stream.

### Without `fly ssh`: `machine:push-board`

```bash
bun run machine:push-board --board <id> --project <project> [--dry-run]
    [--target-url https://<project host>] [--token "agent <project>"]
    [--source-data-dir <dir>] [--source-url http://127.0.0.1:8787]
```

Run on the Mac. It takes the same steps as `machine:move-board`, in the same
order, with the same checks. Only the transport is different: it uses no
`fly ssh`.

1. The bundle goes over HTTPS to the project's own hostname, which the board
   router sends to the project's machine. The request is
   `PUT /api/board-import/<id>` (`packages/server/src/routes/board-import.ts`),
   and it carries the project's existing Access service token. That is the
   token named `agent <project>` in `access.local.json`, read from the
   Keychain where `cf:sync-config` stored it. The push mints nothing.
2. The machine checks the push the same way `machine:move-board` checks an
   upload (`board-import-store.ts`, then `readBundle`). It stages the push
   under `/data/board-imports/<id>/` and restarts.
3. The boot imports the push as `cw`, before the server starts
   (`board-import-cli.ts apply`, from `entrypoint.sh`).
4. The Mac polls `GET /api/board-import/<id>` until the import is recorded.
   It then compares fingerprints (`POST /api/board-import/<id>/print`) and
   archives its own board, which is reversible.

**What the machine accepts.**

- **Only the board its lead leads.** `CW_LEAD_BOARD` becomes
  `CW_BOARD_IMPORT_BOARDS`. A machine without a lead board accepts none.
- **Only a request through the tunnel.** It must carry `cf-ray` and a stamp
  signed for the Access application in front of the host. The stamp must name
  no email and must carry a service token's `common_name`. Set
  `CW_BOARD_IMPORT_CLIENT_ID` to also require one particular client id.
- **Never a board it already holds or has already staged.** `importBoard` also
  refuses to write over any file. So a second push or a second boot never
  overwrites edits made on the machine after the move. A push has no
  `--replace-stale`, and records no print at import: redo a failed push with
  `machine:move-board --replace-stale --unrecorded-copy`.
- **Never the Mac paths a doc was bound to.** These are sent nowhere, and
  `--sync-config` is not offered here.

**Reading the result.** The status of each push is in
`/data/board-imports/<id>/status.json`: `staged`, `importing`, `imported` or
`refused`, with the reason.

## Bound files after the move

On the Mac a doc can be bound to a `.md` in a repo, and the server keeps the
two in step. The machine cannot reach that repo. `machine:sync-board` holds
the binding from the Mac instead: one process per board, which joins each
doc's editing socket as a co-editor does, writes the file when the doc
changes, and applies the file to the doc when the file changes, with the
server's own serializer and block diff, so threads on untouched blocks keep
their anchors.

- **Delay.** A remote edit reaches the file 800ms after it arrives (the
  server's own write-back debounce). A file edit is seen within 1s and sent at
  once. With the network, about 2 seconds each way.
- **Restarts.** It records what it last wrote. At start, if only the file
  changed, the file wins; otherwise the doc wins, and a file it replaces is
  copied to `<state dir>/replaced/` first.
- **Edits from the file read as a person's.** They arrive over the editing
  socket, so the server's stale-write guard makes an agent re-read before a
  REST edit replaces them.
- **Off by default, per board.** `--sync-config <path>` writes a config with
  `"enabled": false`; it runs only after a person sets it to true. It is
  refused when group or others can write it, since it names the files the
  sync writes.

It reaches the board the way the relay does, with two credentials: the
project's Access service token, and a board agent token for the one board.
Mint the token on the machine and keep it out of the terminal:

```bash
TOKEN=$(fly ssh console --app cw-<project> -C \
  "curl -s -H 'host: localhost:8787' -H 'content-type: application/json' \
    -d '{\"agentId\":\"<project>-board-sync\",\"boardId\":\"<board id>\",\"label\":\"board sync\"}' \
    http://127.0.0.1:8787/api/board-tokens" | tail -1 | jq -r .token)
printf 'add-generic-password -U -a %s -s cw-<project>-board-sync-token -w %s\n' "$USER" "$TOKEN" | security -i
unset TOKEN
bun run machine:sync-board <config path>
```

On a project with no Access application, give the move `--no-access` beside
`--sync-config`: the config it writes says `"access": false` in its `auth`
in place of the two Access keys, and the sync sends the board agent token
alone. A config that just leaves the keys out is refused, so a forgotten
Access token on an Access host fails at start, not at the edge.

It renews the token itself every 12 hours and keeps the renewed value in its
state dir (`CW_BOARD_SYNC_STATE_DIR`, default
`~/.claude/claude-workspaces/board-sync`, mode 700). Revoking the token on the
machine stops it.

## The transcript store

Every machine sends its session transcripts and analytics events to one
Tigris bucket, `cw-transcript-store`, within about two minutes of each line
being written. Each chunk is compressed and sealed to the review key; a
private or local-only board's chunks are sealed as well to that board's key,
or to the owner key while the board has none. The machine holds only
public keys (`STORE_KEYS`), so it cannot read back what it sent. The Mac reads
the store with `bun run store:read`.

**Who makes what.** The first `fly-provision.yml` run, for any project, makes
the bucket with versioning on, the review, owner and usage key pairs, and the
Mac's read-and-list credential; each identity and credential is sealed to the
Mac and stored on `handoff:pull`. The run also writes the bucket's admin
credential to the `fly-org` environment as the secret `STORE_BUCKET_ADMIN`, and
the public keys as the variable `STORE_KEYS`, so later runs find the store
made. Every run then mints the machine a writer, a credential that may put
objects under `<app>/` and `<app>_lead/` and nothing else, and sets it as the
app's secrets. The writer is kept nowhere else. To replace one, unset
`STORE_S3_ACCESS_KEY_ID` on the app and dispatch the workflow again. A
`machine:deploy` from the Mac makes none of this.

**Who reads what on the machine.** Claude Code writes every transcript mode
600, so only its owner can read it, and a user's processes can read each
other's environment, so neither owner may hold the writer. The entrypoint
runs three processes, the way the backup splits into `cw` and `cwbackup`:

| Process | User | Reads | Holds |
| --- | --- | --- | --- |
| `store-uploader.ts` | `cw` | `/data/claude-projects`, the data dir's event logs | public keys only |
| `store-uploader.ts` | `lead` | `/data/lead/claude-projects` | public keys only |
| `store-sender.ts` | `cwstore` | the two spools | the writer, nothing else |

Each reader writes its sealed chunks into its own spool, `/data/store-spool-cw`
or `/data/store-spool-lead`, which is `cwstore:<reader>` mode 3770: the reader
may add files and remove only its own, and no other user can enter.
The sender puts each file under the key its name stands for and then removes
it. It refuses, and leaves in place, a link, a file with a second name, one
the reader does not own, one over 64 MiB, and one whose key is not under that
reader's host, so a reader cannot get the sender to upload its credential or
to write under the other host. A reader holds, and logs, a chunk the sender
would refuse rather than count it sent. The sender sends chunks before the
manifests that list them, and one spool's failed put does not stop the other.

**Checking it.** `bun run store:read list --host cw-<project>` counts the
objects under both hosts and opens one transcript and one event chunk,
printing keys, sizes, line counts and a hash, never content.
`bun run store:read check --hosts cw-<project>` opens every chunk of a day
and raises any fault to Sentry (`store-check.ts`).

## Restore

```bash
bun run machine:restore --project <project> [--snapshot <key>]
```

It downloads the newest snapshot (or the named one) with the admin
credential, decrypts it on the Mac, so the identity never goes near the
machine, and copies the result up. On the machine it holds the services off
with `/data/maintenance`, moves the current data dir and transcripts dir to
`<dir>.before-restore-<time>` (never deletes them), unpacks the restore in
their place and restarts.

The restored data is the newest snapshot, up to six hours old. Anything
written after it is in `/data/cw.before-restore-<time>`.

## The restore drill

```bash
bun run machine:drill --project <name>-test
```

Run it once before any outsider gets a link, then after any change to
`infra/project-machine/`. It refuses a project whose name does not end in
`-test`, because it destroys the volume. It seeds a board named "Riverbend
drill" (refusing a server that holds any other board) with two fixture docs,
a task, which writes the board's event log, an agent note and a session
transcript. It counts and hashes the docs, the events, the notes and the
transcripts, backs up with the machine's own credential, destroys the
machine and the volume, deploys again, restores, and counts and hashes again.
The logs are compared on the lines the backup held, since a running server
may append to them. It prints `PASS` only when all four match and none was
empty.

## Checking the walls

Two checks show that one project cannot reach another. Both print a table
and exit 1 unless every row passes, and both take `--dry-run`, which prints
what they would run and runs nothing.

### The network wall

```bash
bun run machine:network-wall --dry-run
bun run machine:network-wall [--region sjc]
```

This shows two Fly private networks unable to reach each other. It makes
three throwaway apps, each with one `shared-cpu-1x` machine of 256 MB running
a small listener on port 8797:

| App | Network |
| --- | --- |
| `cw-walltest-harborlight` | `cw-walltest-harborlight` |
| `cw-walltest-riverbend` | `cw-walltest-riverbend` |
| `cw-walltest-harborlight-peer` | `cw-walltest-harborlight` |

The first two are set up the way `machine:deploy` sets up two projects. Each
machine probes the other in both directions, by `<app>.internal` and by 6PN
address, and every probe must be refused, time out or fail to resolve. The
control runs first: each machine reaches its own listener, and the peer, a
second app on Harborlight's network, reaches Harborlight by name and by
address. A failed control fails the run before any wall probe is read, so a
probe that cannot connect to anything cannot pass as a wall holding. A
listener answers with a banner, so a probe counts as connected only when it
reached this check's own listener.

Every app the run made is destroyed at the end, also when a step fails. If
apps from an earlier run still exist, it refuses to start and names the
`fly apps destroy` commands; it does not destroy apps it did not make. A
destroy that fails also fails the run, and the run names what is left.
`fly` runs with the org token the way `machine:deploy` runs it. A dry run
reads neither the token nor the org.

### The daily wall report

```bash
bun run machine:wall-report [--projects a,b] [--no-drift] [--dry-run]
```

The daily prod check runs this. It reports three things.

**Cross-project refusals**, in the terms of
`packages/server/test/cross-server-walls.test.ts`. On each project machine,
`wall-probe.ts mint` signs one value of each signed type that has an expiry
(`wt2`, `ft1`, `fc1`, the app voice token) with that server's key. Then
every machine gives its verdict on every machine's values. The control is
the issuing server accepting its own values. Every other server must refuse
each one with `bad_signature`, which means its key differs. Each value
expired an hour before it was made and names a board, doc and person that do
not exist, so nothing carried between machines is a credential. Each value
is checked at a time inside its window, so the signature check is the only
check it reaches. The types that never expire (`at1`, `at2`, `gp1`, `vk1`,
the session cookie) are not minted, because a minted one would be a live
credential. Their keys are derived from the same key file. The probe reads
the key file and never writes it.

**Cloudflare's config**, per project, from `terraform output` (read in
CI with the state bucket's read-only key, below). Each project must have
its own Access application with an audience no other project has, and hosts no other project's
application lists. Its tunnel must be `cw-<project>` with its own origin, and
the tunnel's public host must be one its own application gates. Its board
router route must point at a host its own application gates. The Access
team domain must be set. Audiences are compared and never printed.

A project with no Access application (every new one) runs the board's own
Google sign-in instead, so it passes those Access checks, and the three
`CF_ACCESS_*` checks below, only when its machine says that sign-in is on
(`wall-signin.ts`). The probe reads the running server's settings with the
server's own parser: `CW_SIGNIN` must be `better-auth`, with a Google client
and secret, and `CW_SIGNIN_ORIGIN` must be the project's own address, which
`CW_PROXIED_TRUSTED_HOSTS` must hold. Any other mode or address fails, and so does a `CF_ACCESS_*` value left on that
server, a machine that does not answer, and one whose image is older than
the check. The report asks these machines with `--no-drift` too. Only the
mode and the address leave the machine, never the client or its secret. A
project that has an Access application is judged on it alone.

**Drift**, because `machine:deploy` never sets a secret that already exists,
so a hand-set value would otherwise go unnoticed. The report flags drift and
changes nothing. Per machine:

| Check | Passes when | Read from |
| --- | --- | --- |
| Fly network | the app `cw-<project>` is on the network of that name, and no other app is on it, listed project or not | `fly apps list`, read in CI |
| No public address, no Fly service | the app holds no public IP and no machine publishes a service | `fly ips list`, `fly machine list` |
| Admission settings | each setting `settings.ts` names matches what the deploy would set now | the server's environment, through `wall-probe.ts machine` |
| Trusted emails | `CW_PROXIED_TRUSTED_EMAILS` is unset or holds the owner alone | the same |
| Loopback uid policy | the lead's uid is refused and `CW_LOOPBACK_SKIPS_ACCESS` is `1`; the users it still admits are listed | the same, and `/etc/passwd` |
| `git-push.json` | it parses; each repo is listed with whether every push waits (a `.github/` change always does), and a board served by the Mac's git relay is named without its repos, which only the Mac lists | the file on the volume |
| Push repo is this project's alone | no other machine's `git-push.json` names the same repo, unless every project naming it lists it in `sharePushRepos` | the same file on each machine, and the Mac's machine list |
| Push repos are on the machine list | every repo in `git-push.json`, and every repo the server holds a write deploy key for (`CW_GITHUB_PUSH_KEYS`, names only), is in the project's `pushRepos` | the machine, and the Mac's machine list |
| Deploy key | the lead's key is read-only on GitHub | its public half, matched against `gh api repos/<repo>/keys` for each repo the lead clones or may push to |
| Tunnel ingress | cloudflared runs the named tunnel, whose ingress sends the project's host to the server and everything else to a 404 | Cloudflare's API |

Per project it also checks two things off the machine:

| Check | Passes when | Read from |
| --- | --- | --- |
| `fly-p<number>` environment | the GitHub Environment exists, admits `main` alone, and holds a `FLY_DEPLOY_TOKEN` updated in the last 45 days | `gh api` on the repository's environments |
| Live Access policies | the project's Access application admits only the emails, domains and service tokens `access.local.json` lists, with no bypass and no `everyone` | Cloudflare's API |

Across the account it checks four more things. No secret in the repository
or any environment other than `fly-org` is named `FLY_API_TOKEN`: CI deploys with one
token per app (`bun run fly:ci-tokens apply`, `infra/cloudflare/README.md`
"Fly's CI tokens"), and the org token stays in `fly-org`. The staging app's
environment, `fly-appkit-staging`, gets the same row as a project's. When
the router config has more than one origin and binds the one address's board
paths (`bindBoardPaths`), `ONE_ADDRESS_ORIGIN` must be set: unset, the router
answers 404 there for every board, so no machine is handed another's stamp
and no board opens. With those paths unbound the router never sees the one
address, and unset passes. A value that is not one of the origins always
fails. No
service token may be admitted by two projects' Access applications. A
Cloudflare plan in CI mode (no lock, nothing applied) must have no changes,
which shows that the live Access applications and policies, the tunnel
configurations and the router Worker's bindings match the config. The
probe's output carries addresses, hostnames, audiences and uids and no
secret, and the report prints only whether each one matches. `--no-drift`
leaves this part out.

It runs on the Mac, which holds no Cloudflare token and not the Fly org
token. Two reads need one, so CI makes them: `.github/workflows/wall-read.yml`
runs every day and on a dispatch from main.

- **Cloudflare.** A job in `cloudflare-prod`, with the token and state
  key cloudflare.yml's apply uses, reads prod's Terraform outputs, each tunnel's configuration, the
  live Access applications and service token names, and a plan in CI mode.
- **`fly apps list`.** A job in `fly-org-read` reads each project app's name
  and network with `FLY_READ_TOKEN`, which reads every app and the org and
  can change nothing: no deploy, no machine control and no WireGuard, so no
  `fly ssh`. `fly-ci-tokens.yml` cuts it from the org token every week for
  14 days, so the daily job never holds the org token.

Each job seals what it read to the Mac's handoff key (`infra/handoff/`),
because the artifacts of a public repository are public, and uploads it as
`wall-read-cloudflare` or `wall-read-fly`. The report downloads the newest
run's artifacts with your `gh` login and opens them with the handoff key
(`wall-read-pull.ts`). It reads only runs on main that a schedule, a push or
a dispatch started. Each read gets a row that names its run and fails when
the read is over 36 hours old or missing; to make a new one, run
`gh workflow run wall-read.yml --ref main`. The read is prod's, so the
report has no `--tf-env staging`.

Everything else runs on the Mac. `fly ips list`, `fly machine list` and
`fly ssh` use each app's own token (`mac-ops.ts`). The deploy-key and GitHub
Environment reads use your `gh` login. The admission settings compare
against the Terraform outputs and the owner's address, and that address is
the one Keychain entry the report reads.

The projects are `--projects`, or else every project the outputs give a
tunnel. With fewer than two project machines there is no pair to compare,
and the report fails and says so. It reaches each machine over
`fly ssh console`, so a machine must run an image built from a commit that
has `wall-probe.ts`.

## Cost

By Fly's price list (October 2026, cheapest regions; `sjc` may cost a little
more), a `shared-cpu-1x` machine with 512 MB is $3.69 a month running all
the time and a volume $0.15 per GB-month, attached or not. Tigris bills
storage at its own list price; the drill board's snapshot, transcripts included, was 10 KB. The remote
builder Fly creates on the first deploy stops itself when idle.
