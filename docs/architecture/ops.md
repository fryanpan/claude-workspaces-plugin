# Ops modules: supervisor, liveness, memory and deploy

The Ops box's modules: health and restart limits, liveness and the event loop, memory probes, server starts, dependency install and deploy restarts. The health check's budgets are [supervisor.md](supervisor.md).

> Moved out of [overview.md](overview.md) on 2026-11-24, when the overview was cut to a map. "The diagram" and "the picture" below mean the package diagram there.

`supervisor-health.ts` joins Ops and moves no boundary. It is the health
check `scripts/serve.ts` runs against the server it supervises — one HTTP
request to a route that already exists, a verdict, and a restart ledger that
outlives the supervisor — so the server imports only its probe-marker
constant, and only so `sentry.ts` can leave the probe out of tracing.

`supervisor-restarts.ts` joins Ops beside it and moves no boundary. It is the
half of that check which has to remember something across a process: the
three-per-hour limit, the `supervisor-restarts.json` ledger it reads, and the
first-bind grace the ledger lengthens. The split is one-way —
`supervisor-health.ts` imports it and nothing imports back — and it exists
because the two halves answer different questions: the health file reads a
socket, this one reads a file written by a supervisor that no longer exists.
`server-starts.ts` reads the same ledger, and now reads its `restarts` field
rather than a bare array.

`liveness.ts` joins Ops and moves no boundary. It is a pure description of
whether THIS process is bound and owns the machine's discovery slot, which
`GET /api/deploy` carries beside the deploy verdict. It sees no `Request` and
does no I/O: `bin.ts` constructs the one real discovery reader, on the same
seam rule as `deployer` and `secretWriter`, so no test resolves the
developer's own `~/.claude`.

`event-loop.ts` joins Ops and moves no boundary. It is an observer plus a
helper, importing nothing from the subsystems it watches: a lag monitor that
reports a turn which held the single JS thread past a threshold and names the
requests in flight at the time, and `timeSlice`, the budget a long pass uses to
hand the loop back. `server.ts` registers each request at the front door and
arms the monitor beside the other running-board timers; `doc-suggest-ops.ts` is
its first `timeSlice` caller. The reason it exists is that the 2026-09-16
outages were legible only as a 404 that took 56 seconds: the block itself was
recorded nowhere.

`sync-waits.ts` and `process-sample.ts` join Ops beside it and move no
boundary. They fill in the rest of the `[loop] blocked` line:

```
[loop] blocked 1847ms — nothing in flight; in pass: file-poll (held 0ms); waited on: git status (doc copies) 1.8s; across it: cpu 41ms, 4ms ready but given no CPU, 19 page-ins, heap 290→290MB, 0 voluntary and 12 involuntary context switches; no GC ran during it; …
```

- **`waited on`** names the synchronous child processes and file calls that ran
  since the monitor's last tick, longest first, at most three, each with its
  total and its call count when over one. Every synchronous spawn in the
  server process goes through `syncWaits.time(label, fn)`, as do the bound-file
  guards' synchronous reads, writes and checks, the poll's synchronous stat,
  the doc state store, the task sidecar write and the events log append. Labels are a closed type, so no argument or path can
  be logged; a new call site adds its label there. When the recorded time is
  under half the block, the clause ends `leaving 1.8s in no recorded call`.
  With nothing recorded it says `no recorded child process or file call ran
  for 1ms or more`. Other synchronous file calls are not recorded.
- **`ready but given no CPU`** is the kernel's runnable time less CPU time
  (macOS only). Near the block's length, the OS did not schedule the process;
  near zero with low CPU, the process was waiting on something.
- **Context switches** are weaker evidence. On macOS the voluntary count moves
  with disk waits but stays at 0 while waiting on a child process or a lock,
  and the involuntary count climbs whether the process runs or waits.

`heap-probe.ts` joins Ops beside it and moves no boundary; only
`event-loop.ts` imports it. A block over a second also says whether a garbage
collection ran during it (a `WeakRef` sentinel re-armed every tick, because
JavaScriptCore exposes no GC timings) and, at most once a minute and only when
the last measured rate predicts under 300 ms, the heap's size, object count and
ten commonest types. It was added after eight CPU-bound 2–3 s blocks on
2026-10-31 that a 1,000-task fixture could not reproduce, so the next one has to
say for itself whether it was the collector or JavaScript.

`memory-log.ts` and `memory-footprint.ts` join Ops and move no boundary. They
write the `[doc-store] mem` line: the footprint macOS counts, read every 30
seconds through `bun:ffi`, printed on a 64 MB move or every five minutes, with
the window's requests by route family and its busiest doc-store activator.
Each line also carries the JS heap, and every ten minutes one carries the
heap's commonest object types and biggest growers, so heap growth can be told
from native growth. `doc-store.ts` owns the sampler and `server.ts` counts each request at the
front door; neither module imports a subsystem.

`held-sizes.ts` joins Ops and `ydoc-sizes.ts` the doc-store group; neither
moves a boundary. A collection that lives as long as the server is wrapped
where it is made (`tracked('activity.seen', new Map())`), under a label fixed in the
source, and each mem line ends with the ten largest (`sizes=`), the eight that
grew most since the line before (`sizesGrew=`), and the same two for the
collections that count bytes (`sizesBytes=`, `sizesBytesGrew=`).
`cold-threads.anchorBuffers` is the bytes that cached comments' anchors keep
alive. `yjs.unfinished` and `yjs.pending` are zero on healthy docs. A label a
reader could not answer for is named in `sizesUnread=`. A new long-lived
collection takes a label, or growth in it goes unnamed.

`forced-collection.ts` and `connection-counts.ts` join Ops and move no
boundary. The first runs `Bun.gc(true)` when the heap is over 700 MB, at most
every 30 minutes, and logs `[mem] forced collection` with what it freed.
`result=held` means it freed under a quarter, so the memory is in use; the next
try waits six hours. `result=freed` means only that it freed more than that:
compare the second heap figure with the `baseline=` of about 300 MB, because a
leak from 300 to 500 MB under 200 MB of garbage also says `freed`. It does not
run while a meeting records or within a minute of an audio frame on a sound
socket, and logs `forced collection deferred` at once and each hour instead. An
open, silent socket does not hold it off. The `/v1/chat/completions` voice API
and an attached app's proxied socket are not counted as sound. The second
counts open sockets by kind and SSE streams for that line and the memory line.

Why the heap climbs without a leak: Bun asks for a collection about once a
second, but JavaScriptCore makes nearly all of them "eden" ones, which never
free an object that survived an earlier one. Its rule for a full collection
(`Heap::updateAllocationLimits`, with the growth factor Bun 1.3.10 sets) waits
for about four times what the last full one left. Measured in CI on
2026-12-21, on Linux and macOS with the RAM size set to 16 GB: a 300 MB heap
fed only short-lived objects climbed to 1,194 MB, then fell to 300 MB. With
`BUN_JSC_heapGrowthMaxIncrease=1` it fell at 597 MB. That a prod climb is this
and not a leak is not proven until a `result=freed` line ends near the baseline.

`Bun.gc(true)` stopped the thread for these times (median, then longest):

| Heap | Kind | Runs | macOS arm64 | Linux x64 |
| --- | --- | --- | --- | --- |
| 700 MB | freed to 307 MB | 20 | 83, 183 ms | 99, 156 ms |
| 700 MB | all in use | 10 | 118, 147 ms | 221, 232 ms |
| 1.2 GB | freed to 307 MB | 20 | 236, 330 ms | 145, 154 ms |
| 1.2 GB | all in use | 10 | 132, 439 ms | 286, 298 ms |

A slow SSE reader is not a cause of heap growth: Bun holds its backlog outside
the JS heap (`sse-writer.ts` has the measurement), so it shows as footprint.

`server-starts.ts` joins Ops and moves no boundary. `bin.ts` records every
start of the process in `server-starts.json` beside the deploy log: once at
start, and again once serving, with the deploy it confirmed. It reads the
watchdog's restart ledger at that moment, because the ledger keeps only an
hour. `scripts/server-starts.ts` (`bun run starts:report`) reads a day of
those records back for the health check, and the planned uptime report will
use the same record to label outages as deploys.

`dependency-install.ts` joins Ops beside it and moves no boundary. It is the
`bun install --frozen-lockfile` runner, taken out of `deploy.ts` so the deploy
verb and `scripts/serve.ts` run one copy: the verb installs before the restart
it schedules, and the supervisor installs before it builds or boots, which
covers the manual pull-and-kickstart fallback the verb never sees.

`deploy-restart.ts` joins Ops beside it and moves no boundary; the `deploy*.ts`
glob draws it. It is how the deploy verb restarts the server: a graceful
shutdown that exits 75, which `scripts/serve.ts` turns into its own non-zero
exit, so launchd's KeepAlive relaunches the job. It replaced a `launchctl
kickstart -k`, after which the supervisor exited 0 and stayed down whenever
launchd did not complete the kickstart.

`deploy-relays.ts` joins Ops beside it and moves no boundary; the `deploy*.ts`
glob draws it. It is how a deploy that pulled reaches the org relay and the
GitHub relay, which run from the same checkout under their own LaunchAgents:
it walks each relay's module graph from its `relay-bin.ts`, and runs
`launchctl kickstart -k` on each loaded relay the pulled paths reach, before
the server's own restart. Its `launchctl` is injected, and only
`createDeployer` wires the real one. The labels live here, and both installers
(`infra/org-relay/`, `infra/github-relay/`) import them.

`supervisor-reap.ts` joins Ops beside them and moves no boundary. It is the
SIGTERM-then-SIGKILL sequence `scripts/serve.ts` runs on its children before it
exits, moved out of the script so a test can drive it, and it imports nothing
from the server.

`supervisor-stop.ts` joins Ops beside them and moves no boundary. It is the
exit code the supervisor uses on a stop signal, non-zero under launchd so the
job comes back, and it imports only a Node builtin because `scripts/serve.ts`
loads it before `bun install` runs.

`supervisor-hang-capture.ts` joins Ops beside them and moves no boundary. It is
what the supervisor records before it restarts a server that is listening and
not answering: a `sample` of the child into the data directory, the machine's
swap and memory-pressure readings, and the child's RSS and page-ins.
`supervisor-health.ts` imports its budget and runs it through an injected hook;
it imports nothing from the server.

`supervisor-boot-steps.ts` joins Ops beside them and moves no boundary. It is
the log line `scripts/serve.ts` writes before and after each step it runs
before spawning the server (install, `git describe`, port wait, both client
builds), with a still-running line every minute for the async ones. It
imports nothing from the server.
