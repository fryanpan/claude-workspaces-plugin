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
   return address, its state and its PKCE challenge. The service saves an
   attempt, sets a cookie for it and sends the browser to Google.
3. Google sends the browser to `/callback/google`. The service spends the
   attempt, exchanges Google's code, checks the ID token and sends the browser
   to the board's own callback with a one-use code.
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
| `src/store.ts`, `migrations/` | The three short-lived D1 tables |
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
- **Rate limits.** 30 starts and 60 redemptions a minute from one network,
  counted by each Cloudflare location separately. If the limiter itself
  fails, requests pass: no other check depends on it.

## Replacing a secret

- **Google's client secret:** make a second one in Google's console, store it
  in the Keychain entry, `keys.ts send`, dispatch the workflow, then delete
  the first in Google's console.
- **The master key:** every board's secret is derived from it, so replacing it
  stops Google sign-in on every switched board until each is switched again.
  Switch them back to `google` first. Then remove the Keychain entry, run
  `make-master`, `send` and the workflow, and switch each board over.

## What D1 keeps

A row is deleted when it is used, and a cron trigger deletes unused ones
within ten minutes of expiry. Codes, states, cookies and access tokens are
stored as hashes only. A finished sign-in's profile (address and name) is
stored in the clear until it is redeemed. Cloudflare's Time Travel can restore
a D1 database to any minute of the last 30 days, so someone with the
Cloudflare account could read such a row for that long.

## Tests

`packages/server/test/signin-broker*.test.ts` run the service, the deploy and
the commands against fakes, and a real board server against the service.
`test/workerd.test.ts` runs the shipped bundle in workerd with a local D1.
