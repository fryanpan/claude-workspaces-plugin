# Testing standards

What a test in this repo has to do to be worth its runtime. Each standard
names the check that enforces it. `bun run test:audit` is the mechanical half;
it counts proxies for three of these and ratchets the counts down via
`scripts/test-audit.baseline.json`. A count may only fall — lower the baseline
in the same commit that lowers the count.

It reads untracked files as well as tracked ones, so a test you have written
but not staged is judged locally exactly as CI will judge it once committed.
It used to enumerate with `git ls-files` alone, which made the gate blind to
the new tests it exists to check.

## 1. Assert behaviour, not source shape

Drive the thing and assert what it did. A regex over a bundle, a source file
or a stylesheet's text is not a test of behaviour: it passes when the string
survives a rename that breaks the feature, and fails when a refactor moves a
declaration that still works. For layout and styling, render the page and read
the computed value — `bun run ui:shot` gives you a real browser.

*Check:* `test:audit` counts source/bundle/stylesheet reads in test files that
assert with `toContain`, `toMatch`, `toBe`, `toEqual`, `toStrictEqual` or an
ordered comparison. It cannot tell a legitimate read (a generator's output)
from an illegitimate one, so the count is a ceiling, not a verdict.

**The read does not have to be in the test file.** A test that imports a
module from its own test tree which reads source counts too, and the site
listed is the import line. Nine MCP tests read `packages/mcp/src` through
`packages/mcp/test/harness/mcp-source.ts` and were invisible for as long as
that harness existed; two of them had widened their slice to the whole file
tail while the table stayed green. Moving a read one module away is not an
escape.

A reading module is assumed to hand that text to its importers. To be exempt
it needs three things, and the marker is only one of them:

1. a comment line holding nothing but `audit: no-text`. Prose that quotes the
   phrase exempts nothing — the first version matched it anywhere on a line,
   so deleting the real marker from a harness moved no count at all because
   the module's header paragraph said the words.
2. every exported value carrying an explicit type or return annotation. No
   annotation is no evidence: `export const BOARD_TEXT = TEXT['board.css'];` is a
   one-line hole that inference fills with `string` while a regex sees
   nothing.
3. none of those annotations naming `string`.

So the marker is a claim the check verifies rather than believes.
`packages/workspaces-app/test/css-harness.ts` is the module the exemption
exists for: it reads four stylesheets only to install them in the test
document and returns computed styles, so its forty-six importers are
asserting behaviour, not source shape. Reads under a `fixtures/` path are not
counted at all — a parser driven over sample input is behaviour.

The read may be wrapped: the window is the read call's own parentheses,
followed across whatever lines the formatter put them on. It used to be one
line, which meant a rename could lower the count with nothing converted — PR
718's `src/hub/` → `src/board/` pushed a read in `walk-handoff.test.ts` past
biome's width, biome wrapped it, and the site went uncounted while still
grepping source. A neighbouring statement's literal is still not the read's:
the parentheses bound the window, and a probe in `scripts/test-audit.test.ts`
plants a source literal on the line after a read's closing paren to keep that
true.

Three things the check still cannot see, so a clean table is not proof: a read
whose path is in a constant declared elsewhere, a support module outside a
`test/` directory, and `require()`.

## 2. No fixed sleeps in the server suite

A `sleep(1100)` waiting on the ~1s doc write-back is both slow and flaky: it
pays the full second every run and still loses on a loaded machine. Poll for
the observable the test is actually waiting on — a flushed file, a socket
message, a log line, a row appearing. The house pattern is `waitFor` in
`packages/server/test/wait-for.ts`; `waitForBlock` in `server.test.ts` is the
older hand-rolled form of the same loop.

A wait that is itself the assertion — proving nothing happens inside a debounce
window, or that a TTL has not yet expired — is legitimate. Inject the clock
where the module allows it; otherwise keep the sleep and mark it `// timed:`
with the window it is proving, which exempts it from the audit.

*Check:* `test:audit` counts `sleep(N)` and `setTimeout(fn, N)` with N >= 500
in `packages/server/test`, minus the `// timed:` ones.

*And a second check, in milliseconds rather than sites:* `waitBudgetMs` sums
every fixed wait the server suite always PAYS — no 500ms floor, `// timed:`
waits included, calls to a one-line `settle`-style wrapper resolved to the
window they sleep for, and a timer's callback shape irrelevant. A timer on a
`Promise.race` line, or an inline callback nobody awaits, is a deadline rather
than a wait: excluded, and listed under `--list` with the total it would have
added. The count above is a gate against a new LONG sleep; it read
zero while `sse-replay.test.ts` held 28 waits of 150-400ms (9.7s in one file)
and `sse-keepalive.test.ts` held a correctly-marked `// timed:` 15s that made
it the most expensive file in the suite. A wait exempt from the count is not
exempt from the clock. It is a static sum over source text, so it is not a
wall-clock assertion and reads the same on a loaded runner; the measured
figures and what the sum cannot see are in
`scripts/test-audit.baseline.json`'s own prose.

### The cadences are scaled, so never write one as a literal

Polling cannot shorten a debounce the server itself schedules, and the suite
crosses that chain hundreds of times. So `CW_TEST_TIMING_SCALE` multiplies
every doc cadence in `packages/server/src/doc-store-timings.ts` by one factor.
`packages/server/test/timing.preload.ts` sets it to `0.1` for every `bun test`
run, which is why the documented gate needs no extra flag.

One factor, not one knob per cadence: the ORDER of these debounces is
load-bearing — the `.ydoc` persists before the `.md` write-back, which is what
makes "a crash inside the flush window" a state a test can build. A uniform
scale preserves every ratio. Unset, malformed, or above 1 gives the
production defaults unchanged, asserted by
`packages/server/test/doc-store-timings.test.ts` in a subprocess with the variable
removed from the environment.

`boundReadDeadlineMs` is the one doc timing left at its production 3s: it is
how long a disk gets to answer, and a loaded runner's healthy disk outlasts
300ms. Its ratios are the ones that move: at `0.1` deadline to backoff goes
from 1:20 to 1:2 (3000/6000ms), and the deadline is ten times longer against
the poll and the write-back. The order is production's at any scale above
`0.05`. A pipe from `makeFifo` gets `PIPE_DEADLINE_MS` instead, so a test that
waits out a file that never answers stays short.

The board's own debounces and the spoken pauses take the same factor, in
`packages/server/src/board-timings.ts`.

The consequence for tests: a `// timed:` wait must DERIVE its window from
those constants. `packages/server/test/wait-for.ts` exports one helper per
window, `pastWriteBack` and `afterPersist` among them. A literal `700` meant to
sit inside an 800ms window sits far outside an 80ms one, which silently turns
the race a test builds into no race at all.

*Check:* no check yet. The audit cannot tell a literal that rides a scaled
cadence from one that rides an unscaled timer elsewhere in the server.

### What a server test should not pay for

Three costs came back in every file until they were measured (December 2026).

- **No git unless git is the subject.** The server starts no `git` for a
  folder with no `.git` above it (`noRepositoryAbove` in
  `packages/server/src/git-hardening.ts`), so a temp folder costs nothing. A
  test that needs git asked makes a real repository, or at least a `.git`.
- **One signing key per process.** `signingKeyPair()` in
  `packages/server/test/signing-key.ts` is the key a fake Cloudflare Access
  signs with. Generate a key only for a forger.
- **Release a named pipe before its file goes.** A read parked on a pipe whose
  name was removed first can never be released, and holds its thread until the
  process ends. `releaseFifosIn` in `packages/server/test/fifo.ts`, then
  `unlinkSync`.

*Check:* no check yet, except that the fast lane refuses a file that starts a
program.

## 3. No wall-clock assertions

`expect(Date.now() - t0).toBeLessThan(2000)` fails on a loaded CI runner and
passes on a broken fast path. Assert the order of events, the number of calls,
or the state a scheduler reached — not how long the machine took. Where timing
genuinely is the behaviour under test, inject a clock and advance it.

*Check:* `test:audit` counts `expect()` on a `Date.now()`/`performance.now()`
value or on a variable assigned from a now() delta.

## 4. Every new server module ships with a unit test

A new file under `packages/server/src` lands in the same commit as a test that
exercises it directly, not only through a route that happens to reach it.

*Check:* no check yet. Reviewer's eye on the diff.

## 5. Browser and layout checks run headless

Never drive a human's browser window. `bun run ui:shot` opens headless
Chromium against a throwaway profile. Verify at **1180x820** (tablet/laptop,
where height is the scarce axis) and **430** wide, per
[docs/product/design-mobile.md](../../docs/product/design-mobile.md).

### Two budgets, and neither is vitest's default

A test that launches a real browser pays for a process spawn, a profile
directory and a CDP handshake before any page exists, and then for the page.
Give each its own number.

- **The vitest case timeout.** Vitest's default is 5s; a launch plus a load is
  4–6s unloaded on this machine, so the default loses to a neighbouring suite
  rather than to an assertion. Pass an explicit per-case timeout — the
  Chrome-launching cases here use `60_000`.
- **ui-shot's `--timeout`.** It is the ceiling for load and `--wait-for` only.
  The browser launch has its own `STARTUP_TIMEOUT_MS`, because one number
  doing both jobs failed CI twice with `CDP never came up within 15000ms` on
  a branch whose diff touched neither ui-shot nor the page under test —
  a cold start inside a shard running a hundred other files.

**Real git under `scripts/` has a budget of its own too.** Each git call is
a process spawn, and on a loaded CI shard the first real-git case in a file
took 5.4s against vitest's 5s default, while the same case takes 150ms here.
Give such a describe block `REAL_GIT` (or a case `REAL_GIT_TIMEOUT_MS`) from
`scripts/real-git-budget.ts`, and build a repo the cases share in
`beforeAll` rather than one per case.

### The browser gate: off here, on in CI

**A real-browser case only runs when somebody opted the run in.** Ask for the
binary with `chromeForSuite()` from `scripts/browser-tests.ts` and gate the
suite on it — `describe.skipIf(CHROME === null)`. It answers `null` unless
`CW_BROWSER_TESTS` is set, so `bun run verify` on a developer's machine
launches no browser at all; ci.yml sets the variable on the three steps that
need one (client-boot, the meeting smoke, and the `client-browser` shards of
test:vitest), so coverage there is unchanged.

The old guard asked `resolveChromeBin(undefined)` whether Chrome existed,
which on a Mac is always yes. That is how one `bun run verify` came to open
sixteen headless Chromes in forty seconds, over the top of whatever the owner
was doing. Telling the builder who happened to be running to skip those
members fixed it for that builder and nobody after. `resolveChromeBin` itself
is unchanged and `bun run ui:shot` still works with the gate shut — a
screenshot somebody asked for is not the problem.

**So a local green covers less than CI's, and has to say so.** `bun run
verify` prints `N of M` and names every member it held; report it that way
rather than as a plain green. Inside `test:vitest` the browser cases skip
themselves, and vitest's own skipped count is the only signal — a
module-level notice does not survive a file whose suites all skip.

**And check the guard lets the test run where it is meant to.** A case behind
`skipIf` reads identically to a passing one in a green log, so prove it by
reading the test COUNT off a CI run, not the colour.

*Check:* `scripts/browser-tests.test.ts` holds the gate's own cases,
including that ci.yml still opts in. Whether a new browser-launching member
got marked `browser: true` is still the reviewer's eye.

## 6. The fast lane: what a server test may do to be in it

`bun scripts/test-unit.ts` runs every server test that starts no other
program, in bun processes that each run at most 60 files. `--changed`
runs only what the branch can affect. A real server and a loopback socket are
in: one server costs about 12ms of CPU to start, seed and stop. Out are a test
that starts a program (or loads a test helper that does), one that waits on
the system's file watcher, and a browser test. Nothing is listed by hand;
`scripts/test-tiers.ts` works it out from the test and its helpers.

So give code that runs `git` or `gh` a fake where the program is not what the
test is about. In the lane, starting a program throws and fails the run with
the file's name, even when the code under test swallows the error. CI runs
every file on every push whichever side it is on.

*Check:* `packages/server/test/unit.preload.ts` is the trap, and the run
fails if the files that ran are not exactly the files listed.

## 7. The gates, and what each one catches

`bun run verify` runs all of them. None is a subset of another, and this table
is not the list to work from — `bun run verify --list` is, because it cannot
go stale (`bun run verify:parity` fails the build if it does). The four rows
below are the ones a test author is most likely to be reasoning about.

| Gate | Catches what the others miss |
| --- | --- |
| `test:vitest` | unit + client suites (workspaces-app, core, widget) |
| `test:server` | the server suite; vitest does not run it |
| `typecheck` | type errors; neither runner typechecks |
| `test:audit` | the mechanical half of this file, ratcheted |

The rest — the ci.yml parity check, lint, coverage, `loc:audit`, the
import-direction and import-cycle gates, the architecture gate, the widget
build and its size budget, the build-id and MCP-bundle checks, the leak-gate
self-test, the client-boot check, the plugin-version gate — are members of the
same command. This table names four; `bun run verify --list` names them all,
and is the only count that cannot go stale.
