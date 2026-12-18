# The shared sign-in service

One Cloudflare Worker, at the origin `SIGNIN_BROKER_ORIGIN` names
(`packages/server/src/auth/signin-broker-client.ts`). It is the only return
address Google knows, so a new project board needs no step in Google's
console. Why it may be trusted, and with what, is in
[security.md](../../docs/architecture/security.md), "One service stands
between the boards and Google".

## How a sign-in runs

1. The board asks `/health`. If the service does not answer, the sign-in page
   says Google sign-in is unavailable and the browser goes nowhere.
2. The browser goes to `/authorize` with the board's host as `client_id`, its
   return address, its state and its PKCE challenge. The service puts the
   attempt in a signed cookie and sends the browser to Google. It stores
   nothing.
3. Google sends the browser to `/callback/google`. The service reads the
   attempt from the cookie, exchanges Google's code, checks the ID token and
   sends the browser to the board's own callback with a one-use code. That
   code is the first thing it stores.
4. The board's server redeems the code at `/token` with its own secret and
   PKCE verifier, then reads the profile once at `/userinfo`.

The profile carries Google's own account id (`sub`), and the board files it
under the same provider name as before, so a person keeps their account and
their boards whichever way they came.

## What is here

| Path | What it is |
| --- | --- |
| `src/broker.ts` | The routes, the cookie, what is logged |
| `src/request.ts` | What a request must hold: the host list, the return address, the secret |
| `src/google.ts` | Google's half: the redirect, the exchange, the ID token checks |
| `src/attempt.ts` | The signed cookie that holds one trip to Google |
| `src/access-token.ts` | The signature on the `/userinfo` token, checked before the database |
| `src/store.ts`, `migrations/` | The two short-lived D1 tables, and the row `/health` writes |
| `deploy.ts`, `config.ts`, `smoke.ts` | Puts it live from CI, then checks it |
| `keys.ts` | Makes the master key; sends the three secrets to CI |
| `project.ts`, `mac.ts` | Switch one server over, and back |
| `../cloudflare/apps/signin-broker/` | Its Terraform root: D1, a placeholder Worker, the custom domain |
| `../../.github/workflows/signin-broker.yml` | Deploys it, on a merge that changes it or a dispatch on main |
| `../../packages/server/src/auth/signin-broker-client.ts` | The board's half, which the Worker bundles too |

## Putting it live

Until the three secrets below are in GitHub, the workflow deploys nothing,
says so in a notice, and passes.

1. In Google's console, the client whose id and secret were put in the Mac's
   Keychain lists that origin with `/callback/google` after it as an
   authorized redirect URI. A client used only here needs no other.
2. The Keychain holds `signin-broker-google-client-id` and
   `signin-broker-google-client-secret`, from the board's secret card.
3. On the Mac:

   ```bash
   bun infra/signin-broker/keys.ts make-master --dry-run
   bun infra/signin-broker/keys.ts make-master
   bun infra/signin-broker/keys.ts send --dry-run
   bun infra/signin-broker/keys.ts send
   gh workflow run signin-broker.yml --ref main
   ```

   From the moment the master key is in the Keychain, `machine:deploy` gives
   a **new** project the service instead of its own Google client. So make it
   only when the next commands follow.
4. Wait for the run to pass. Its last step asks the live service's `/health`
   and starts one sign-in, so a green run means it is ready.

## Switching one project over, and back

```bash
bun infra/signin-broker/project.ts <project> broker --dry-run
bun infra/signin-broker/project.ts <project> broker
bun infra/signin-broker/project.ts <project> google     # back
```

Each changes the app's Fly secrets in one restart and then asks the server
which way it uses. Switching to the service is refused, changing nothing, when
the server or the machine's image is too old to know it, when a new release is
still on trial there, or when the service is not ready or does not accept the
board's secret. Going back asks none of that and reads no Terraform output, so
it works while the service is down and for a server that does not answer.
It restarts the machine, so a new release on trial there is marked failed.
Sessions and accounts are untouched both ways. The project's old return address must stay in Google's
console for as long as going back should be possible. A project that
started on the service never had one there: add
`https://<host>/api/auth/callback/google` to the old client before switching it
to `google`.

The Mac's own server takes its settings from its launchd agent. Switch it
last:

```bash
bun infra/signin-broker/mac.ts broker --dry-run
bun infra/signin-broker/mac.ts broker                   # or google, to go back
```

It edits a copy of the agent's plist, puts it in place once it reads back
right, mode 600, and prints the two `launchctl`
lines to run. If `bootstrap` answers with an input/output error, the old
process is still stopping: run that line again. `scripts/launchd/install.sh`
writes the plist afresh without sign-in settings, so run this again after it.

If a project's settings were changed by hand and both ways are set, the server
uses its own Google client and warns at boot.

## When something is wrong

- **The service is down.** Nobody is signed out, and email and password still
  works. Switch a project back with `project.ts <project> google`.
- **What it logs.** One fixed word per event, such as `returned` or
  `bad_client`, in the Worker's log in Cloudflare. Cloudflare's own request
  log is off for this Worker, because it records addresses that hold codes.
- **Rate limits.** A network may make 30 starts and 30 returns a minute. A
  board may redeem 300 codes a minute, counted by its own name after it shows
  its secret, because boards on Fly can share an outbound address. Only
  refused calls to `/token` and `/userinfo` count against an address, 300 a
  minute. Each Cloudflare location counts separately. If the limiter itself
  fails, requests pass: no other check depends on it.
- **`/health` answers 503.** A secret or a table is missing, or the database
  takes no writes, such as after the day's D1 allowance is spent. It tests a
  write at most once a minute for the whole service, and each running copy of
  the Worker keeps its answer for five seconds.

## Revoking one project

Each board's secret has a version, 1 unless `SECRET_VERSIONS` in
`packages/server/src/auth/signin-broker-client.ts` says otherwise. Raising one
board's number retires its secret and no other's.

1. Add the board's host with the next number, such as
   `'riverbend-workspaces.fryanpan.com': 2`, and merge. Never lower a number
   or remove a host: that brings the old secret back.
2. The merge runs `signin-broker.yml`. When it is green the service refuses
   the old secret, and nobody can sign in to that board with Google. People
   already signed in stay signed in, because sessions are the board's own.
   Check it: Google sign-in on that board must now fail. A misspelled host
   revokes nothing. Never re-run an older run of the workflow, which would
   bring the old secret back; dispatch it on main instead.
3. To let the board back in, first deal with whatever exposed the secret.
   Then, on the Mac, from an up-to-date main:

   ```bash
   bun infra/signin-broker/project.ts <project> broker --dry-run
   bun infra/signin-broker/project.ts <project> broker
   ```

   For the Mac's own board, use `mac.ts broker`. To keep the board out, stop
   after step 2. `machine:deploy` does not replace a secret a machine already
   has.

## Replacing a secret

- **Google's client secret:** make a second one in Google's console, store it
  in the Keychain entry, `keys.ts send`, dispatch the workflow, then delete
  the first in Google's console.
- **The master key:** every board's secret is derived from it, so replacing it
  stops Google sign-in on every switched board until each is switched again.
  Switch them back to `google` first. Then remove the Keychain entry, run
  `make-master`, `send` and the workflow, and switch each board over.

## What D1 keeps

Apart from the one row `/health` rewrites, nothing is written until Google has
answered for somebody, so a flood of anonymous starts cannot use up the day's
writes. Somebody who scripts thousands of finished sign-ins with a real Google
account still could, on a plan with a daily limit.

A sign-in's row is deleted when it is used, and a cron trigger deletes unused ones
within ten minutes of expiry. Codes and access tokens are
stored as hashes only. A finished sign-in's profile (address and name) is
stored in the clear until it is redeemed. Cloudflare's Time Travel can restore
a D1 database to any minute of the last 30 days, so someone with the
Cloudflare account could read such a row for that long.

## Tests

`packages/server/test/signin-broker*.test.ts` run the service, the deploy and
the commands against fakes, and a real board server against the service.
`test/workerd.test.ts` runs the shipped bundle in workerd with a local D1.
