# Console views: `GET /v1/views/<name>`

A view is **one read per console surface, computed in core**. The console renders it; it does not
assemble it from raw routes. The first view is `nav-badge` (arch plan Phase 0, item 0.4). Phase 1
moves every view onto the projector's `node:sqlite` read model, and Phase 2 pushes `view → version`
over one SSE stream (below); the wire shape below is the contract those phases keep.

## Body

```json
{
  "view": "nav-badge",
  "version": 1,
  "generatedAt": "2026-09-30T12:00:00.000Z",
  "asOf": "2026-09-30T11:59:00.000Z",
  "stale": false,
  "sources": [{ "name": "analytics", "asOf": "2026-09-30T11:59:00.000Z", "state": "fresh" }],
  "data": { }
}
```

| field | meaning |
|---|---|
| `version` | the schema version of `data`. An added optional field keeps it. Anything a consumer could misread bumps it, and a consumer checks it before trusting `data`. |
| `generatedAt` | when this body was computed. |
| `asOf` | the **oldest** input's as-of time: how old the facts are, which is not the same as how old the response is. |
| `stale` | any source is `stale` or `unavailable`; `sources[].phase` says why (see Source freshness). |
| `ETag` | weak, `W/"<view>.<version>.<hash of {version, stale, data}>"`. It ignores the times, so an unchanged view answers a matching `If-None-Match` with **304** and no body, even after a recompute. `Cache-Control: no-cache`. |

**No clock in `data`.** The ETag is the view's version on the push stream, so `data` carries no
clock stamp and no value computed relative to "now" (an age, an elapsed time). Those live in the
envelope (`generatedAt`, `asOf`, `sources[].asOf`); a consumer derives a duration from an absolute
time in `data` that moves only when its event does (a run's `startedAt`). Otherwise every
re-materialize and every restart would look like a change to every open console.

## Retirement reports

While listening, Serve checks retirement evidence hourly and appends `view.retirement_gate` to its
ledger once per UTC day per retirement, and sooner when the answer or missing conditions change.
A same-day restart reads the previous reports to avoid repeating them. Changing only a last-read
timestamp does not repeat an unchanged answer.

| Retirement | Replacement views | Old paths checked |
|---|---|---|
| W1-T5061, Console snapshot cache | now, inbox, feedback, host, repositories, workstreams | status, recent, inbox, daemon-health, repos, repos/summary, feedback, operator-activity |
| W1-T5062, Serve rotation memos | agent, actions, workstreams, inbox, host | action-results, operator-activity, inbox/attention-census, self-measurement, operator-agent/* |
| W1-T5063, repository ledger index | repositories | repos, repos/summary |
| W1-T5065, analytics caches | analytics (including stored usage) | analytics |

Paths in the table have the `/v1/` prefix. Per-instance copies also count. `met` requires seven
days of effective serving without a demotion, at least one Console read of **each** replacement
inside that same window, and no Console reads of any old path. Fleet reads do not affect that
answer. The evidence comes from mode-change ledger rows and the route rollup's per-consumer
`lastAt`, including the active hour and each view answered within a batch request.

A restart of Serve keeps the evidence. A view that is promoted again within 15 minutes of the start keeps the
time it was first served; a later promotion starts the seven days again. A clean stop hands its partial hour to
the next Serve, also when it had no read, so the hourly coverage has no gap. A Serve that crashed leaves one.
`state/view-retirement-evidence.json` holds the evidence, so only the first report reads the whole ledger; each
later one reads from the last complete read on, with one hour of overlap.

`not_met` names every missing condition with its view or path, reason and `lastSeenAt` (`null`
when never observed). `unknown` means evidence could not be read or cannot establish the full
seven days. Missing or damaged rollup files, unreadable ledger sources, gaps in the hourly
coverage and missing mode history never establish a measured zero. Reports contain `asOf` and
`windowStart` so their window can be checked. These rows describe evidence; they change no
switch and remove no route.

A held record of one of these tasks can name the report as its condition:
`dispatch_hold_until: ["gate:view-retirement"]`. The daemon then ends the hold when the newest report of that task
is `met` and not older than two days. Any other answer, or no readable report, keeps it. The daemon reads the
report from `state/view-retirement-evidence.json` and measures nothing itself.

## Source freshness (Phase 4)

Each `sources[]` entry carries structured fields beside `name`, `asOf`, `state` and `reason` (all optional,
so a reader of the four keeps working and no view's version moved; `src/lib/view-freshness.ts`):

| field | meaning |
|---|---|
| `kind` | `ledger`, `github`, `plan`, `host-probe`, `analytics`, `inbox-store`, `repositories`, ... (the name's prefix) |
| `instance` | the instance the source belongs to |
| `phase` | why it is not fresh: `warming`, `catching_up`, `refreshing`, `behind`, `failed` or `elsewhere` |
| `lagMs` | how far behind it is, measured when serve judged it for this response |
| `etaMs` | how long until it is caught up, when that is known (a projector catching up) |
| `budgetMs` | the bound it is judged against, so a client can age it between events |

`reason` is display prose only. **Never parse it**: a console reading "catching up: ... done in about S s"
with a regex judged core's normal post-boot catch-up stale. Read `phase` and `etaMs`.

Serve judges **every** source at request time (and in the push stream's 1 s judge sweep) against one
budget table. A source its producer called fresh whose `asOf` is older than its budget reads `stale`,
phase `behind`, and changes the ETag. The worker posts each source's newest reading whenever it changes,
so a body whose data did not move (and so was not re-posted) still ages from its newest reading.

| kind | `asOf` | budget |
|---|---|---|
| `ledger` | the newest applied row | 10 s since the projector's last good tick. A catch-up is `catching_up` with `etaMs`; a lease held by another serve is `elsewhere`; a failing tick is `failed`; a body committed before serve started is `warming`. |
| `github` | when the open-PR snapshot was saved | 180 s (three missed one-minute saves) |
| `plan` | when the checkout was checked, or the oldest plan commit on origin/main it lacks | 120 s behind origin/main. Before, it was always `fresh`. A checkout that cannot be compared is `unavailable`. |
| `host-probe` | the probe's sample time | 180 s (three missed 60 s probes). Before, it was always `fresh`. |
| `analytics`, `inbox-store` | the snapshot's own time | their producers' bounds (nav-badge) |

A kind with no budget row is judged only by the state its producer gave it.

An input that is cold makes its value **absent with a reason**, never a zero. A view's query
parameters narrow it; an unusable one answers 400 `invalid_request` with a `detail`.

## Served from the read model (Phase 1)

A view the read-model worker materializes (`src/lib/read-model-worker.ts`, its `READ_MODEL_VIEWS`) is
served from serve's in-memory body map (`buildReadModelViewRoutes`, `src/lib/views.ts`). A request
reads no file and no SQLite.

- **Warm boot.** Serve loads the last committed bodies from core's read model at start, so a restart
  answers at once. Until an instance's projector ticks, its `ledger:<instance>` source reads `stale`
  with the reason `read model warming`.
- **Per-source freshness.** Every read-model body lists a `ledger:<instance>` source per instance it
  read. Its state is re-judged on each request against the worker's latest tick. It goes stale when that
  projector is more than 10 s behind, has failed, or another serve holds its lease, and the `reason`
  says which. A re-judged `stale` changes the ETag.
- **Keys.** The query string, sorted by parameter name, selects the body (`?instance=console`); an
  unkeyed view has the empty key.
- **Switches.** `state/read-model/switches.json` holds `{"projector": "on"|"off", "push"?: "on"|"off", "views":
  {"<name>": "serve"|"shadow"|"off"|"auto"}}`, and serve re-reads it every 5 s off the request path.
  With no entry, `read-model`, `agent`, `inbox-thread`, `inbox-threads`, and `changes` default to
  `serve`. Every other view defaults to `off`. The `rmd read-model switch` receipt uses these same
  defaults when it names the previous mode. An absent file writes one `read_model.switch_absent`
  row. An unreadable file writes a `read_model.switch_unreadable` row (once per distinct reason)
  and returns every view to its default.
  - `off`: the view's Phase 0 computation in core answers where one exists (nav-badge), otherwise
    **404 `view_disabled`**, and the console reads its own legacy routes.
  - `shadow`: **legacy primary**. The Phase 0 computation answers where one exists (nav-badge),
    otherwise **404 `view_shadow`** so the console falls back (now, repositories). After every
    response, a sample (at most one a minute per key) goes to the worker's comparator
    (`src/lib/view-shadow.ts`), which diffs the view body against the legacy side: serve's rendered
    legacy body for nav-badge, and for now and repositories the core computation the worker's legacy
    providers produce. The HTTP answer being a 404 does not stop the comparison. Serve also DRIVES
    every shadowed key through the same sampler on its 5 s switch recheck, so each key is compared about
    once a minute with no console traffic; a driven sample counts as a sample, never a request.
    Readiness (`data.shadow` in `/v1/views/read-model`) is read from the persisted counters in
    `<stateDir>/read-model/view-shadow.json`, so it shows from boot, not only after this process
    compared something. That file stays on the persistent disk when the DB moves to scratch, so a
    deallocate keeps the streak; an older DB's `view_shadow` table is read until its first save.
  - `serve`: the read-model body answers. A view with no body yet answers from its Phase 0
    computation, or **404 `view_not_ready`**.
  - `auto`: the view answers as `serve` while its shadow readiness (`data.shadow` in
    `/v1/views/read-model`) reads `ready`, and as `shadow` otherwise, unknown readiness included.
    The comparator keeps sampling it while it is served, so a real diff demotes it. Each change of
    its effective mode writes one `view.auto_promoted` or `view.auto_demoted` row with the reason.
- **Comparing a view that nobody reads (W1-T18498).** Views too slow for the fast lane are built in the heavy view
  lane, which ends when no Console reads. A view there takes no samples while the lane is ended, so it could not
  become ready. Once an hour (`READ_MODEL_COMPARE_EVERY_MS`) an ended lane that holds a view set to `auto` or `shadow` and
  not ready starts again for that view only.
  - The wake builds only those views. It ends as soon as each key of every unit it still owns has been built and compared,
    and within three minutes in any case (`READ_MODEL_COMPARE_AWAKE_MS`; a build under way keeps its own limit below). Its thread then exits and its
    memory goes back. A unit that moves to the fast lane takes its keys out of the turn, including the end row's
    `keys` and `compared` counts. Requests in a sample held for that unit count toward its next sample.
  - It does not count as a read. A Console read that needs a view of the lane takes the lane over: the views it needs are built
    too, and the 10 minutes apply again.
  - A lane that already runs, for the pages somebody reads, is handed such a view once an hour as well (W1-T19222).
  - Each such view gets a wake of its own, one after the other, with its own three minutes: a slow view takes no time from the next (W1-T19830).
  - A single heavy-lane build running longer than ten minutes (`READ_MODEL_HEAVY_BUILD_LIMIT_MS`) is ended with its thread.
    `read_model.view_build_ended` names its view, instance when scoped, elapsed `ms`, and `retryInMs`. Its comparison turn ends
    too, so the other views can go on. The limit counts the build's time, separately from the turn's time.
    That unit waits an hour after the end before another comparison or saved-board rebuild; each further end doubles the
    wait, up to one day. A read can start it during the wait. The last body and the old route answer meanwhile.
    A heavy build that finishes after more than a minute logs `read_model.view_build_long_finished` with its view, instance
    when scoped, and full elapsed `ms`, in addition to the watch's once-only `read_model.view_build_long` report.
  - `read_model.view_lane_restarted` with `reason: "comparison"` marks the wake. `read_model.view_lane_idle_ended` marks its end, with
    `reason` (`compared`, `comparison time limit`, or `build time limit`), `awakeMs`, `keys`, `compared`, the thread's `cpuMs` and the largest heap seen,
    `peakHeapBytes`. `legacyMs` is how long computing the old side took, with `legacyUnfinished` when the wake ended first (W1-T19201).
  - The Workstreams comparison keeps the few rows that it uses of each ledger archive on disk, beside those of `GET /v1/operator-activity`,
    so the next wake opens only the archives that are new or changed.
- **Two ways to be ready.** A view is ready after a full day of samples, one a minute per key, with no real
  difference. It is also ready after matching samples in 72 different hours, with at least one per key per hour
  on average (`SHADOW_READY_HOURS`). Both ask for at least three times the view's daily requests in samples. A real difference
  starts both again. More than six hours with no matching sample (`SHADOW_HOURS_GAP_MS`) starts an unfinished count of hours
  again; a full one stays, because a ready view is no longer woken. Views judged page by page (`inbox`) use the daily rule only.
  For per-project views (`now` and `agent`), every registered project with a committed page must earn its own daily or
  hourly count. A quiet project remains required while its page is committed, and a newly committed project must earn
  its count before the view can serve in `auto`. A real difference resets every project's count. If the committed page
  list cannot be read, readiness is refused. Aggregate counts saved by earlier builds cannot qualify a project.
  After a serve restart, a saved ready verdict stands only if it covered every page that the registered projects have now.
- **GitHub fetcher (Phase 1 cutover).** `"github"?: "serve"|"worker"` in the same file picks who keeps
  serve's GitHub gateway warm. Absent or `serve`, serve does. `worker` hands the keep-warm to the
  read-model worker only while its thread is heard from and holds the core lease; otherwise serve's
  resumes within one 5 s recheck. Exactly one runs, each handover writes one `github.keep_warm.owner`
  row, and both roll up as `github.keep_warm.rollup`. The inbox slow lane fetches nothing: it reads the
  board snapshot that walk persists, and its bodies carry a `github:<owner>/<repo>` source that reads
  stale past 180 s and unavailable, with the reason, while the snapshot is missing or incomplete.
- **Worker diagnostics.** The worker ledgers `read_model.lease_acquired` and `read_model.lease_elsewhere`
  when an instance's lease changes hands, and `read_model.slow_tick` when one projector tick takes longer
  than the 10 s stale bound. A source's staleness is judged from when its tick completed.
- **Materialize budget (P2-08).** View units share the pass budget with projection. The worker
  measures each unit and paces later builds by its cost; a unit that will not fit is deferred to a
  later pass. `read_model.materialize_deferred` records due units skipped for budget, at most once
  per 10 s. A unit too large to share a pass runs in a solo tick.

## Push: `GET /v1/views/events` (Phase 2)

One SSE stream says WHICH view bodies changed; the client refetches only those, with `If-None-Match`
(`src/lib/view-events.ts`). It carries versions, and a body only when it is small (below), and **the version is the ETag**. The ETag
ignores times, so after a serve restart an unchanged view keeps its version and nothing is refetched.
Read scope, like every view; schemas `ViewHello`, `ViewEvent`, `ViewHandover`, `ViewVersions` in
`openapi/daemon.yaml`.

```
retry: 3000

id: <bootId>:<seq>
event: hello
data: {"bootId":"…","serverNow":"…","views":{"now":{"instance=core":"W/\"now.1.…\""}},"disabled":["repositories"]}

id: <bootId>:<seq>
event: view
data: {"view":"now","key":"instance=core","etag":"W/\"now.1.…\"","stale":false,"emittedAt":"…","asOf":"…","cause":"body"}

: hb

event: handover
data: {"reason":"recycle","retryMs":0}
```

- **`hello` on every connect** is the resync: the full `{view: {key: etag}}` map of served bodies, and
  the views not switched `serve` in `disabled`. The client diffs it against what it holds. There is no
  event log; `Last-Event-ID` is only logged (`view_events.open`).
- **`view`** when a served body's ETag changes. `cause: body` is a new body from the read-model worker.
  `cause: judge` is the 1 s sweep re-judging each body's sources exactly as a GET does, so a stalled
  projector flips the view stale on screen without a worker message. The event's `etag` is the one the
  refetch answers with.
- **Small bodies ride inline** (P2-05): a judged body of at most 4 KiB (nav-badge is ~1.5 KB) is the event's
  `body`, exactly what a GET would answer, so the client applies it with no refetch. A larger body (`now`)
  is refetched.
- **`view.emitted`** (P2-07): at most one ledger row per view key a minute samples an emitted event, with
  `rowTs` (the newest ledger row the body reflects), `emittedAt`, `cause`, `bytes`, `inline` and
  `subscribers`, so the host-side hops of the latency budget (row → screen) are measured on one clock.
- Views emit while their serving mode is `serve`, including views served by default. `?views=a,b` narrows the stream.
  Keys carry the instance (`instance=console`), so one stream covers every instance.
- **Backpressure:** while a socket holds more than 64 KiB, a new event REPLACES the one pending for its
  key, so a slow reader costs at most one event per key. A reader backed up for 60 s gets `handover`
  (`slow_consumer`) and its reconnect resyncs from `hello`.
- `: hb` every 25 s. When serve drains for a restart, every stream gets `handover` (`recycle`) at once,
  so the drain is not held and EventSource reconnects immediately.
- **Not read attention.** An open stream never extends serve's recycle patience (a console tab left
  open would otherwise hold a stale serve up to an hour). The refetches it causes are ordinary reads.

- **Kill switch.** The stream is DARK until `state/read-model/switches.json` says `"push": "on"`. Absent
  or `off`, it answers 404 `push_disabled`, and switching it off hands every open stream over
  (`handover`, reason `push_disabled`) within the 1 s sweep. The client's reconnect then gets the 404
  and falls back to the versions poll below, which stays up. A bad `push` value makes the whole file
  unreadable, which keeps push off.

`GET /v1/views/versions` answers the same map as JSON, with its own ETag (304 when unchanged): the
client's fallback poll while its stream is down.

## `read-model` (version 1)

`data.instances[]`: `{ instance, generation, lease: held|elsewhere|none, heldBy?, quarantined, reason? }`.
It is the read model's own status: the committed projector transactions per instance DB, who holds the
writer lease, and how many future-dated rows were quarantined.

## Rules for a new view

1. Name it after the surface (`nav-badge`, `now`, `repositories`), not after its inputs.
2. `compute` runs on the request. It must be synchronous and cheap, over in-memory caches or one small
   file, and it must never read the ledger union or call `gh`.
3. Declare it in `openapi/daemon.yaml` under `/v1/views/<name>`, with its `data` schema.
4. Register it in `src/lib/serve.ts` through `buildReadModelViewRoutes` (`src/lib/views.ts`): a Phase 0
   computation in `legacy`, or a read-model materializer in `READ_MODEL_VIEWS`.

## `nav-badge` (version 1)

`data.agent`: `{ count? | atLeast?, proposalIds, instances[], reason? }`.
- This is the operator-agent sparkle badge, summed over every daemon instance serve holds (core plus each registry instance). `?instances=a,b` narrows it.
- `count` is present only when every instance was counted; otherwise `atLeast`, a floor. `instances[]` says which ones were counted and why not.
- It is a port of the console's `generateProposals` plus `visibleProposals` (remudero-console b66762a). The port is `src/lib/nav-badge-view.ts`, over serve's analytics snapshot, operator-agent memory and settings.
- `proposalIds` (at most 20) lets the console compare its own engine against core's until core is the only engine.

`data.inbox`: `{ ready?, needsYou?, fleet?, reason? }`.
- These are open inbox items by who must act.
- The source is `state/inbox-classified.json`, which serve's slow lane (the read-model worker's second thread,
  `src/lib/read-model-slow-lane.ts`) rewrites every minute with or without a reader: on a change, and at least every
  5 min. `GET /v1/inbox` writes nothing. The daemon's fleet lane files from the same file.

## `repositories` (version 2)

Dark until `switches.json` sets `repositories` to `serve`; until then it answers 404 (`view_disabled`,
or `view_shadow` under `shadow`) and the console reads each instance's `repos/summary` as before. Schema: `RepositoriesView` in `openapi/daemon.yaml`.

`data.instances[]`: `{ instanceId, summary?, reason? }`, one per instance serve holds.
- `summary` IS that instance's `GET /v1/i/<instance>/repos/summary` body (`RepoDashboardResult`),
  computed by the read-model worker from the instance's projected `repo_row` table (`src/lib/repositories-view.ts`),
  less its `generated_at` (`RepositoriesSummary`). That time is the `repositories:<instance>` source's `asOf`.
- Version 2 (P2-BUILD-B) moved `generated_at` out of `data`; version 1 carried it in each summary.
- A `reason` beside a `summary` means the last recompute failed and the summary shown is older.

`data.projects[]`: `{ project, repos[{ id, reponame, instanceId, state }], worst{ state, repoId, repoName } }`.
- This is the console's `groupRepoProjects`, precomputed. Projects come from the instance registry, in
  first-seen order, and a repository the registry names no project for is its own project.
- `state` (`RepositoryState`) runs worst first: `unavailable` (no summary), `stale`, `unknown` (no
  ledger), `verified`. `worst` is the FIRST repository in the project holding the worst state: the
  "Unavailable · worst is remudero" line.
- It judges only what core measured. A console that cannot reach core still overlays its own
  transport failure.
- `data.projectsReason` is present when the registry could not be read.

## `inbox` (version 1)

`GET /v1/views/inbox?section=<s>[&cursor=<n>]`: one page of one inbox section, materialized by serve's
slow lane (the read-model worker's second thread, `src/lib/read-model-slow-lane.ts`) every minute with
or without a reader, from the same classification pass that writes `state/inbox-classified.json`. A read
answers from memory. Schema: `InboxView` in `openapi/daemon.yaml`.
- `section` is required: `needsYou`, `ready`, `drafting`, `notReady`, `declined` or `fleet`. A request
  without it answers 400 `invalid_request`.
- `data`: `{ section, items[], counts, page{ index, of, total, next? } }`. Each item is GET /v1/inbox's
  item for that lane; a `needsYou` item adds its `lane`. `counts` is GET /v1/inbox's counts, on every page.
- Pages: every body stays under 64 KiB. The first page has no `cursor`; `page.next` is the next page's
  `cursor`. A page that empties is dropped from memory and the store, so it is never served stale.
- Source: `inbox-store:core`, `asOf` the pass's time, budget 180 s (three missed passes).
- Dark until `switches.json` sets `inbox` to `serve`. While dark (or before its first body) it answers from
  GET /v1/inbox's last classification in this serve and never classifies on a read: 400 when there is none.
  Under `shadow` that is the comparator's legacy side.

## `feedback` (version 1)

`GET /v1/views/feedback[?status=<s>][&cursor=<n>]`: one page of GET /v1/feedback's entries, all of them
(no `status`) or one status, materialized by the slow lane on the same cadence. Schema: `FeedbackView`.
- `data`: `{ status, entries[], counts{ total, byStatus }, page }`. Pages as for `inbox`.
- An entry whose proposal PR merged reads `accepted`, as GET /v1/feedback's body does after its write. The
  view only projects it: it writes nothing. A PR the gateway could not read marks the entry `unverified`.
- Source: `feedback-store:core`, budget 180 s.
- Dark until `switches.json` sets `feedback` to `serve`; while dark it is computed inline from the entries.

## `needs-you` (version 1)

`GET /v1/views/needs-you`: the console's /needs-you in one read (P4-T08). Schema: `NeedsYouView`.
- A view of views: serve's main thread recomposes it from bodies it already holds, every instance's `now`
  and the `inbox` view's `section=needsYou` page, when one of them moves. It reads no store.
- `data`: `{ decisions[], inbox?{ items, counts, page }, instances[]{ instance, reason?, counts?{ decisions,
  decisionsMore, actions }, actions?, decisionsReasons? }, reasons?{ inbox?, instances? } }`.
- `decisions[]` merges every instance's `now` decisions, newest `askedAt` first; each keeps its `instance`
  and answer route.
- An input with no usable body is absent with a reason, never zero: the instance (or `inbox`) carries the
  reason, and an `unavailable` source `read-model:now@<i>` (or `read-model:inbox@core`) names it.
- Sources: the union of the inputs' sources. Dark until `switches.json` sets `needs-you` to `serve`; while
  dark it answers 404 `view_disabled`.

## `now` (version 3)

`GET /v1/views/now?instance=<id>`: everything the console's /now renders for one instance. Schema:
`NowView` in `openapi/daemon.yaml`.
- A request without `instance` answers 400 `invalid_request`.
- An instance the worker does not project answers 404 `view_not_ready`.
- The worker materializes it unless `now` is `off`, and serve answers only under `serve`, or under `auto` while
  its readiness reads `ready`. Otherwise it answers 404 (`view_disabled`, or `view_shadow` under `shadow`
  and a not-ready `auto`), and the console reads `/v1/status` and `/v1/recent` as before.
- The worker builds `now` in its heavy view lane, which ends after 10 minutes with no Console read
  (`READ_MODEL_HEAVY_IDLE_MS`), whatever the switches say (W1-T15003). The next read starts it again and is answered
  from the last body while the board is rebuilt. See "Comparing a view that nobody reads" for its hourly wake.
- A start of serve is no read (W1-T18973), and neither are the supervisor's smoke requests: the lane waits for the first read.
  Until then the last committed body answers and says that it was carried across the start. That first read writes
  `read_model.view_lane_restarted` with `reason: "first read since the start"`.
- A read hands the lane only the views its page needs (W1-T19222): `/v1/i/<x>/views/now` needs that project's board, the badge needs
  every project's. A path that needs none of them does not start it. Two views are also read by routes that do not name them:
  `/v1/registry` needs `instances`, and an operator agent GET that takes its rows from the read model needs `operator-agent-rows`
  (`READ_MODEL_UNNAMED_VIEW_READS` lists both). Its other routes need neither. A view no read asked for keeps its last body, as while
  the lane is ended, until a read asks for it. When a read starts the lane for fewer units than it owns (`units`),
  `read_model.view_lane_restarted` names how many in `handed`.
- Two things run without a read ten minutes after such a start, when the old generation is gone. One is the first comparison. The
  other is the rebuild of a board that other code saved and no read asked for, so that no reader waits for it
  (`reason: "board saved by other code"`, when it starts the lane). A saved board that ends 100,000 facts or more below the
  newest one gets the same rebuild and the same reason, whichever code saved it (W1-T20493): a new start had cut its load short.

`data`: `{ instance, board{ counts, spendTodayUsd, taskProjection, tasks[], groups{ running,
needsYou, blocked, queued } }, prQueue, actions[], recent{ entries[], mergedToday{ count, day } }, health{
diskFreeBytes?, rateLimitRemaining?, daemon{ state, at?, reason? }, reasons? }, decisions[], decisionsMore?, decisionsReasons? }`.
- Version 3 (P4-T08) replaced `questions` (`{ count }` or `{ reason }`) with `decisions[]`, so the console answers in
  place. A consumer checks `version === 3`; one release reads both 2 and 3.
- Version 2 (P2-BUILD-B) removed every clock value from `data`: `board.generated_at` (use the envelope's
  `generatedAt`), `health.sampledAt` (the `host-probe:<i>` source's `asOf`), `health.lastPollAgeMs` and
  `tasks[].elapsedMs` (derive the running time from `startedAt`). There is no v1 body; a consumer checks
  `version === 2`.
- `health.daemon` is `{ state: "polling" }` while the instance's newest `daemon.*` row is under 5 min old, else
  `{ state: "silent", at, reason }`, where `at` is that row's own time (absent when the live ledger has none). It
  changes only when the daemon goes silent or resumes, so a consumer ages `at` itself.
- The gauges `diskFreeBytes` and `rateLimitRemaining` are rounded down to two significant figures (exact
  below 100), so a reading that barely moved between two 60 s probes does not move the ETag.
- `tasks[].lastActivityAt` and `actions[].sortAt` move only on a row that changed something: a
  `sweep.disposed` row re-emitting the disposition already recorded for that PR is not activity.
- `groups` is the console's `groupBoard` as ordered id lists.
- `tasks[].workerState` (`working`/`tool-executing`/`quiet`), `workerStateSince` (quiet only) and `processUnevidenced` are
  the board row's worker liveness, added without a version bump: /fleet evidences a worker process only from them.
- `actions[].strike` is `{ n, of }`, parsed once from the sweep's reason.
- `health` is the selected instance's own host probe. A field it could not read is absent and named in `health.reasons`.
- `decisions[]` is every open thing the operator answers (`src/lib/now-decisions.ts`), newest first, at most 50
  (`decisionsMore` counts the rest): `{ id, kind, instance, taskId?, title, prompt, options?, currentAssumption?,
  impactIfWrong?, askedAt?, answer{ method, path, tier, fields, input } }`.

  | kind | source | `answer.path` (tier) |
  |---|---|---|
  | `grill` | core's feedback entries parked `grilling` | `POST /v1/feedback` with `replyTo` (low) |
  | `task_question` | core's `plan/questions.ndjson`: a QUESTION on an open task with no later answer line or `panel.question_answered` fact | `POST /v1/questions/answer` (low) |
  | `manual_approval` | an open escalation of class MANUAL on the instance's board | `POST /v1/manual/approve` (high: the console runs the confirm nonce) |
  | `escalation` | any other open escalation with an issue | `POST /v1/escalation/mark-handled` with a `disposition` from `options` (low) |

  An answer re-materializes the body at once: a `panel.question_answered` row moves the generation, and a
  reply or a store append moves core's feedback dir or question store, which the view fingerprints. The
  decision then leaves `decisions` and the ETag moves; the clock alone never moves it. An escalation's reply
  text is not offered as an answer: `/v1/escalation/reply` steers nothing yet (W1-T4471).

  Each escalation is answered on its OWN instance. Core's decisions name the unprefixed routes above; another
  instance's name its mount, `/v1/i/<instance>/manual/approve` or `/v1/i/<instance>/escalation/mark-handled`.
  That route closes the issue and ledgers into the instance's own state, and the decision leaves that
  instance's body once its GitHub snapshot reads the issue closed.
- `decisionsReasons` names a source not read for this instance, by kind: grill and task questions live in core.
- Under `shadow`, the comparator (`src/lib/view-shadow.ts`) diffs a sampled body against `/now`'s legacy
  sources. Those are GET /v1/status's board and PR queue over the instance's live file only, plus a fresh
  host probe of that instance, computed in the worker (`createNowView`'s `legacy`).
- Probe gauges come from the view whenever both probes read them, so two samples moments apart are not a diff.

## `host` (version 1)

`GET /v1/views/host`: the console's /host page in one read (arch Phase 4 §1.1 and §5, P4-T14, W1-T5053,
`src/lib/host-view.ts`). Schema: `HostView`. Dark until `switches.json` sets `host` to `serve`.

`data`: each part is the body its route answers, built by the same function.
- `control` (GET /v1/control/status), `accountUsage` (GET /v1/account-usage, without its `*AgeMs` fields,
  which move on every sample; each `*AsOf` stays), `providerRouting` (GET /v1/provider-routing), `skills`
  (GET /v1/skills's list) and `selfMeasurement` (GET /v1/self-measurement).
- `gauges`: the EXACT disk free bytes of core's state dir and the REST `rate_limit` remaining, with
  `reasons` naming why one is absent. `now` carries the same gauges as bands.

Built in the read-model worker's view thread, re-sampled at most once a minute (`HOST_PROBE_INTERVAL_MS`).
`gh api rate_limit` and the self-measurement ledger union are read asynchronously there; each answer lands
in the next build without a file re-read. Sources: `host-probe:<i>` (the sample time), `account:<i>` (the
account cache's `usageAsOf`, stale while the usage is unknown), `ledger:<i>` and `host-readings:core` (the
newest reading in `gauges` and `selfMeasurement`, so it also moves when an asynchronous answer lands).
- The GET writes nothing. The credit-state edge is ledgered by the slow lane's credit-edge unit, once
  per change, whether or not anyone reads (§5 GET write 1).
- Shadow side: serve's computation over the same deps its routes answer with, the gauges and the
  measurement taken from the view's latest body (as `now` takes its probe gauges). Serve can hold a body one
  sample behind the worker's, so those two parts are paired by `host-readings:core`: a difference between two
  times is `timing`, and one at the same time is `real`.

## `workstreams` (version 1)

`GET /v1/views/workstreams`: the operator activity page, one body across instances (arch Phase 4 §1.1,
P4-T11, W1-T5050, `src/lib/workstreams-view.ts`). Schema: `WorkstreamsView`. Dark until `switches.json` sets
`workstreams` to `serve`; until then the console reads `/v1/operator-activity` as before.

`data.instances[]`: `{ instance, activity }`, one per projected instance, where `activity` is exactly what
`GET /v1/operator-activity` answers for it (`OperatorActivityResult`), built by the same
`buildOperatorActivityProjection` over the projector's `activity_ring` (the newest 500 rows of any step)
instead of a request-time ledger union. The plan half reads what the route reads: the checkout's plan,
`projectPlan` over the live ledger and the persisted GitHub snapshot, and the dispatcher's frontier.
- Rebuilt when the ring takes an insert, the plan changes or the GitHub snapshot is re-saved, once the first
  unbuilt change is 1 s old: a burst of inserts costs one build.
- Sources: `ledger:<i>`, `plan:<i>` and `github:<i>` per instance.
- Shadow side: the route's computation (its memoized ledger union, up to the ring's newest row) over the
  same build's plan half, so a diff is a ring row the union disagrees with.

## `actions` (version 1)

`GET /v1/views/actions`: the actions page, one body across instances (arch Phase 4 §1.1, P4-T13, W1-T5052,
`src/lib/actions-view.ts`). Schema: `ActionsView`. Dark until `switches.json` sets `actions` to `serve`;
until then the console reads `/v1/action-results` as before.

`data.instances[]`: `{ instance, results }`, one per projected instance, where `results` is exactly what
`GET /v1/action-results` answers with no filter (`ExternalActionResultsEnvelope`), built by the same
`buildActionResultsProjection` over the projector's `external_effect.reconciled` facts (every rotation the
projector applied) instead of a request-time ledger union. A filtered read (`taskId`, `actionId`,
`changedSince`, `limit`) stays on the route.
- Rebuilt only when a reconciled fact is applied: each tick folds the facts past the last `seq` it read.
- Sources: `ledger:<i>` per instance.
- Shadow side: the route's computation (its memoized ledger union, torn rows classified as the route does)
  up to the projector's newest applied row at the build, so a diff is a reconciled row the two disagree on.
- The route's window applies: its union reads only the rotations within `STATUS_BOARD_WINDOW_MS` of the newest
  (at least `STATUS_BOARD_MIN_ROTATIONS`). No rotation retains a reconciled row, so each sits in one file at or
  before its stamp, and the view keeps the facts stamped after the newest rotation the window leaves out
  (`rotationWindowExcludedThroughMs`, the union's own selection). A window move rebuilds the body.
- A torn row is not seen: the projector keeps no text of it to classify. Where the route answers
  `ledger-partial`, the view answers the rows it holds, and the shadow shows that diff.

## `changes` (version 1)

`GET /v1/views/changes`: what merged in each repository over the last days (W1-T19199, `src/lib/changes-view.ts`).
Schema: `ChangesView`. Served with no switch entry: no older route answers the same, so there is nothing to compare.

- `""` is the overview: per instance `{ instance, repository, state, hours[], plain[], repairs[], unchecked[], written[] }`. `hours` counts
  merges per UTC hour by kind (`change`, `upkeep`, `plan`, `dependencies`), and changes per area their titles name.
  `plain` holds titles that read without knowing the code (at most 4 per half UTC day, one per area first). `repairs`
  holds merges whose own text names the earlier pull request they fix ("Since #N ...") or take back; it misses any other.
- `?day=<YYYY-MM-DD>&instance=<i>` is every merge of one repository in one UTC day. A day with none answers 404
  `no_changes`, so read only days that `hours` names.
- Kept: today and the seven UTC days before it.
- Kind and area come from the title by rule. `summary` quotes the pull request: its opening sentences (`from: text`) or
  its first acceptance claim (`from: promise`). `unchecked` quotes what its author wrote was not checked.
- `written` is the text a small model wrote about a finished UTC day (W1-T19254). The repository's own daemon writes and
  stores it (`src/lib/changes-summary.ts`); the view only hands it on. The overview has each day's `headline`, and the
  day's body has `themes` and `check`, each citing its pull requests. `cited` of the day's `changes` are named. A day
  without a text has a `state` instead: `waiting` (not written yet), `nothing` (only upkeep and plan records merged),
  `failed` or `unreadable`. Today has none until it ends.
- **Merged only.** The view does not know whether a change is live, and a reader must not say so.
- Source: `github:<i>` per instance, `asOf` when its closed list was last seen, `unavailable` with why when the saved
  file cannot be read. It is read in one pass that parses only the kept days' lines (`readRecentMergedRows`): measured on
  94 MB, 23,666 rows: 0.4 s, 16 MiB at the peak, under 1 MiB held.

## `agent` (version 1)

`GET /v1/views/agent?instance=&part=`: the agent pages' reads, one body per (instance, part) (arch Phase 4
§1.1 and §7.1, P4-T12, W1-T5051, `src/lib/agent-view.ts`). Schema: `AgentView`. Both parameters are required.
Served with no switch entry. When the switch holds it dark, the console can read `/v1/operator-agent/*`.

`data`: `{ instance, part, repository?, body, scoped? }`. `body` is exactly what the part's route answers for the
instance: `history` = `GET /v1/operator-agent/proposals`, `settings` = `GET /v1/operator-agent/settings` (with
`scoped` = its `?repository=` read), and `experiments`, `delegations`, `follow-ups`, `promotions`, `actions`,
`consequences`, `intent-plans` = the GET of that name. Each is computed by the route's own readers over the
instance's `panel.*` facts. `proposals` is core's one proposal engine (the nav badge's `operatorAgentCandidates`)
over the instance's committed analytics `source_snapshot` and its history: `{ proposals }`, or `{ reason }` before
a first analytics refresh or for an instance with no repository, never an empty list it cannot vouch for.
- The fold is persisted per instance (`agent_fold(instance, last_seq, state_json)`): only facts past the committed
  `seq` are read, one 5,000-`seq` chunk per pass step, and each chunk that moved the state commits it with that
  `seq` in one fenced transaction. A restart resumes from the committed pair; a refused commit (lost lease) keeps
  the in-memory fold and the last committed pair.
- Rebuilt when the fold moves, the analytics snapshot's as-of moves, or a minute passes (expiries and staleness).
- Sources: `ledger:<i>`; `proposals` adds `analytics:<i>`.
- Shadow side: the routes' computation over the ledger union read the routes' way, up to the fold's newest row.
- Not yet a part: `capabilities` (core serves no such route). `/context` stays a direct keyed GET.

W1-T9244 adds `recordVersion: "operator-agent-records-v1"`, `records` and `coverage` to the proposals body;
the view version remains 1. The existing `{ proposalId, category, signal, confidence }` ranks keep their native
IDs, ordering, thresholds, preference adjustment and terminal exclusion. Each `records` entry names its
rank's `proposalId` and carries `detail` plus a separate `durable` reference.

Reported `detail` has `state: "reported"`, `kind: "generated-recommendation"`, a deterministic SHA-256
`observationId`, exact `repository` and `instanceId`, `proposalText`, `reasoning`, source `observedAt`,
`scoreKind: "native-heuristic"`, measured `evidence` and named `unavailable` facts. Evidence carries numeric
value, unit, source, observation time, freshness and a measured window or explicit null. Native heuristic
confidence is not a probability. Proof-pass history cannot waive validation; approval patterns grant no
auto-merge policy. No savings, cost, causal claim, independent sample size or human consent is invented.
Capacity counts describe their recorded window rather than current workers.

An unregistered rank's `durable` is `{ state: "unregistered" }`. A registered rank instead names
`{ state: "registered", source: "ledger", createdAt, status }`; read its immutable payload from the separate
history part. Generation never appends registration, decisions, outcomes or preferences, and never rewrites
the history payload or its original creation time to attach today's rank score.

Foreign or missing source repository/instance identity, unknown/future/stale clocks and invalid evidence
produce `{ state: "unavailable", reason }` details beside the existing ranks. Committed console/signals clocks
must agree. Missing or malformed source structure refuses generation explicitly. Each source list and the
published rank set are bounded to 100 rows; labels are bounded to 160 characters, rank IDs to 512, proposal
text to 600 and reasoning to 1400. The proposals response reserves envelope space within 64 KiB. Over-budget
details remain unavailable; an over-budget rank set returns a refusal rather than a partial or certified empty
engine. `coverage` names `ranked`, `published`, `complete`, `unavailable` and `capped` counts.

Unchanged source observations retain content identity across refresh and restart; request time never becomes
evidence time. GET reads the committed body and its source envelope. Consumers must honor the envelope's
staleness even when a restored detail describes an observation that was fresh when generated.

The additive body needs its own native qualification before runtime adoption. Historical parity counters for
the old rank-only body are not a qualification receipt for these records. The agent producer declares
`operator-agent-records-v1` as its qualification generation. Native shadow counters are isolated by this
identity; older per-view counters and prior generations remain untouched in the same durable shadow store.
Both matched producers must name the current generation before a sample counts. The worker persists body
provenance beside the exact ETag in its existing meta table, and restores it without relabeling old bodies.
This is provenance of the exact persisted body, not a read-time label or the projector's numeric
generation. One row's malformed provenance is named unknown, never an empty set of otherwise valid bodies.
Warm-boot `auto` resolution refuses missing or older-generation readiness before the first worker tick.
The 24-hour duration, per-key cadence and measured-traffic floors are unchanged. Preserve the existing shadow pairing,
fast comparator ownership, floors, 24-hour horizon and traffic multiplier. This source change authorizes no
switch promotion, serve restart or console adoption; each requires its separate current-generation receipt.

## `incidents` (version 1)

`GET /v1/views/incidents`: the /incidents page, one body across instances (arch Phase 4 §1.1, P4-T15, W1-T5054,
`src/lib/incidents-view.ts`). Schema: `IncidentsView`. Dark until `switches.json` sets `incidents` to `serve`;
until then the console reads `/v1/incidents`, each instance's emergency status and daemon health as before.

`data`: `{ store, instances[] }`.
- `store`: `{ state: "ok", incidents }`, exactly `GET /v1/incidents`' list (`incidentsNewestFirst`), or
  `{ state: "unavailable", reason }` where that route answers 503. Re-read only when the store file's fingerprint
  (size, mtime, inode) moves. Source: `incidents-store:<home>`, as of the file's mtime.
- `instances[].emergency.active`: `GET /v1/operator-agent/emergency/status`'s `active`, by the same
  `activeEmergencyStopsAt`, over the agent view's persisted `panel.*` fold (no ledger read). Source: `ledger:<i>`.
- `instances[].liveness`: a band over the newest projected `daemon.*` row (`instanceLiveness`, as `instances`
  carries it). The raw heartbeat time is never carried, so a beat inside the band does not move the ETag.
- Shadow side: `GET /v1/incidents` over a fresh store read (paired with the body's store as-of, so a write in
  between is `timing`), and each emergency status route over the ledger union read the routes' way, up to the
  fold's newest row at the build. Liveness is the body's own reading: no route bands a heartbeat.

## `instances` (version 1)

W1-T10430 adds optional per-entry `inboxCapabilityEvidence`. Its exact registered repository,
instance, prefix, qualification generation and owned projector generation bind a real bounded
conversation-contract observation. The matching `inbox-capability:<instance>` source is explicitly
kind `inbox-store` and uses that existing 180-second budget. The worker revalidates the registry,
contract file, mount, generation and live lease before publishing. A missing, malformed, unreadable,
foreign, changed or unowned source is unavailable, never last-good positive evidence. Empty legacy
registries (`[]` and `{ "proposals": [] }`) remain compatible, not a revoked capability set.

This is separate from ledger/liveness health: both source readings remain visible, and the root
envelope retains its conservative worst-source semantics. New consumers must require the exact
supported evidence version, qualification identity, repository/instance/prefix and matching current
source before considering contract support independently of unrelated ledger clocks. Old v1 readers
keep their existing conservative behavior; missing new evidence is not a reason to ignore health.
Observation time lives in `sources`, not `data`, so repeated real reads update freshness without
changing content identity. Warm persisted auto-mode qualification from before this generation cannot
authorize the new producer. No switch or service setting changes here.

**Contract support is not reply authorization.** The existing server rechecks the mounted route,
current contract, exact request scope, session/operator, current executable option and stable intent
at write time. No action endpoint or permission is added; the Console consumer and live acceptance
remain separately gated. No request-time ledger scan is introduced.

`GET /v1/views/instances`: one instance list, saying what this serve actually serves (arch Phase 4 §4,
W1-T5056, `src/lib/instances-view.ts`). Schema: `InstancesView` in `openapi/daemon.yaml`. Dark until
`switches.json` sets `instances` to `serve`; until then it answers 404 (`view_disabled`, or `view_shadow`
under `shadow`) and the console reads `/v1/registry` as before.

`data.instances[]`: `{ id, registered, project?, repo?, mode?, prefix, served, liveness{ state, since? },
readModel{ lease }, capabilities{ views[], writes[], coreOnly? } }`, one per instance any list names: the repo
registry's live rows in file order, then any instance the worker projects that no row names, then the host copy's extra names.
- `served` is true when the read-model worker projects the instance and its state dir is mounted in this
  serve. A registered instance with `served: false` needs serve recreated to mount it.
- `liveness.state` is a band over the newest projected `daemon.*` row: `down` once it is older than the
  fleet's stale-heartbeat bound or a quiet-mode pulse's, whichever is longer; `unknown` before any row.
  `since` is that row's own time, present while down, so the ETag moves only when the band does. The
  gateway's liveness watch stays the escalating judge.
- `capabilities.views` and `writes` are what serve answers for the instance (writes under its `prefix`);
  `coreOnly` (on core) names the routes only core answers, for every instance.

`data.hostRegistry`: `in_sync | drifted | unreadable | malformed`, as `/v1/registry`. `data.drift` (present
when any list disagrees): `{ hostOnly[], repoOnly[], unmounted[], unregistered[] }`. `data.registryError` is
the repo registry's refusal code when it could not be read.

Sources: `registry:repo` (the file's mtime as `asOf`; `unavailable` with the reason when it cannot be read)
and `ledger:<instance>` per projected instance.

`GET /v1/registry` answers as a projection of this body (`registryFromInstances`) while the view is
`serve`, with the same wire shape and no file read; otherwise it keeps its own computation, which is
also the view's shadow side. The console's `RMD_CONTROL_REPO_INSTANCES` and
`RMD_CONTROL_ANALYTICS_INSTANCES` retire only after the `agent`, `analytics` and `usage` views fold
every instance in core (CONSOLE-T102).

### Cached analytics details

`analytics.data.instances[]` optionally carries `repository`, captured from the server's configured
instance/registry identity when the snapshot was made. Old snapshots with no identity stay unreported;
neither an instance name nor a historical ledger label supplies one.

Each warm instance also carries an additive `details` envelope (`analytics-details-v1`). `reported`
means the same-as-of `console-signals-v1` and `usage-v1` source rows were read; it is not a metric
validation or freshness verdict. Consumers validate the nested projection's own version and schema.
The instance's `analytics:<instance>` source governs snapshot freshness, including failures on either
detail source. `usage: null` is uncollected, never zero subscription use. No live provider/queue values
or private agent memory are fabricated or transported in these details.

Snapshots missing a companion row, with mismatched times, unsupported/corrupt bodies or over-budget
details explicitly name an unavailable reason without erasing the instance's metrics. Details are
parsed only when their source as-of keys change; there is no request-time ledger scan or provider call.
The optional signal/usage payload is capped at 256 KiB per instance and 1.5 MiB across the response,
leaving space under the console's existing 2 MiB view ceiling. Later over-budget instances retain their
metrics and identity but get a visible details refusal, not silent truncation or a complete-spend claim.

### Independently qualified recent gardener evidence

The existing serial slow lane also captures `gardener-spend-v1` once per analytics refresh interval.
It scans the registered daemon generation's complete retained window, with the existing scan timeout,
abort signal and source/lease/switch fences. Historical scan continuation does not trigger a new
gardener capture on every leg. Collection happens neither on the projector thread nor on a request.
Registry identity and enabled inventory must agree before and after collection; missing, revoked,
malformed, unreadable, cancelled or changed-generation evidence cannot publish a verified zero.

`instances[].gardenerSpend` uses its own persisted source time and `gardener-spend:<instance>` source
reading. Consumers must judge that source for this metric, rather than treating a fresh gardener
reading as fresh historical analytics. Historical `analytics:<instance>`, benchmark incompleteness,
old snapshot clocks and damaged archives remain unchanged. Cold historical analytics may therefore
carry recent gardener evidence while historical coverage remains missing and the envelope stale.
Unknown prices remain unknown; reported worker prices and subscription calls are not new invoices.

Before any independent source row exists, old embedded spend can retain its historical clock. Once
an independent row exists, including a failed first capture, old embedded success cannot substitute
for it. Later failures retain the last committed evidence with an explicitly failed source. The
existing 64-KiB fleet budget reserves monetary payloads before optional worker-call coverage.
Cached restart and HTTP reads require no ledger scan. Legacy/shadow disagreement remains subject
to the existing parity gates; this source separation does not promote a view or authorize adoption.

## Code health measurement scope

The quality producer reads original SARIF from the CodeQL job and uses explicit analysis targets
when available. When explicit targets are absent and extracted-file diagnostics can be verified,
it records `codeql-extracted-files` for the configured language. The diagnostic must come from a
successful invocation, and each location must resolve to a matching indexed artifact under
CodeQL's source root.

Published CodeQL 2.27.3 JavaScript SARIF shows the driver descriptor referenced by ID and index
and one source-root artifact location per notification. The released queries select extracted files
with a source-relative path. [SARIF example](https://github.com/snoopysecurity/dvws-node/blob/4221c04f132960a0ccca4bf5aa5f3a9f53172778/codeql-results.sarif)
[JavaScript and TypeScript query](https://github.com/github/codeql/blob/a1575b98a8cc19bcfa7bb6cb41be688cb3dae65c/javascript/ql/src/Diagnostics/ExtractedFiles.ql)
[Python query](https://github.com/github/codeql/blob/a1575b98a8cc19bcfa7bb6cb41be688cb3dae65c/python/ql/src/Diagnostics/ExtractedFiles.ql)
[Actions query](https://github.com/github/codeql/blob/a1575b98a8cc19bcfa7bb6cb41be688cb3dae65c/actions/ql/src/Diagnostics/SuccessfullyExtractedFiles.ql)

Expected-file baselines, result locations, and configured globs provide context only. Original
SARIF with missing, ambiguous, or unsupported measurement evidence stays partial. The pinned CodeQL
Action can omit diagnostic notifications from the original output. [CodeQL Action SARIF options](https://github.com/github/codeql-action/blob/33d7b85da1a04171e211befe2c739303b9a4c066/src/codeql.ts#L796-L838)

The metadata records a file count and a method-bound scope hash, so an explicit-target baseline is
incomparable with an extracted-file measurement. The metadata and structural diagnostic omit
measured file paths and result messages. Each measurement covers the files reported by that run.

## Console latency: `POST /v1/console/telemetry` (Phase 2)

The console's hops (stream relay, refetch, render) are measured into core's own ledger
(`src/lib/console-telemetry.ts`). The browser beacons one record per applied view update to a console
route, which forwards the batch (at most 50 records, 16 KiB) here with the ingest-only token or the write
token. Each record becomes one `console.latency` row: `view`, `key`, `cause`, `emittedAt`, and the
millisecond hops `transportMs`, `fetchMs`, `coreMs`, `applyMs`, `paintMs`, `totalMs`, plus
`clockOffsetMs`. Rows are paced to about one a second after a burst of 60; the answer counts what was
`dropped`, and a `console.latency_dropped` row (at most one a minute) carries the count. Schema:
`ConsoleTelemetryRequest` in `openapi/daemon.yaml`.

## DAILY PR CUTOFF FINDING

**2026-10-29; runtime cause remains unknown; activation is not qualified.** This finding refreshes
the repository evidence for W1-T10985. At 17:12:26 UTC, all three deployment-registry state roots
were absent in this worker environment; live state is outside this worker's read authority.
No authoritative manifest, immutable report revision, required-source receipt or natural hourly
publication receipt was readable here. An absent local store must not be interpreted as an empty
live corpus: `readDailyProgressManifest` can return generation zero for an uninitialized location.

The task's commissioning provenance reports three natural hourly jobs on October 29 with
`lastSuccessAt: null` and `closedThrough: 2026-10-26`, plus disabled repository and consolidated
Today/Yesterday views. Those are inherited observations, not refreshed job clocks or current
source measurements. The reported memory repair, PR #15244, does not establish source coverage,
publication adoption or serving readiness.

**Scope and missing evidence.** The checked-in deployment registry names the following candidate
sources. The exact current authorized repository set must instead come from the validated
repository evidence inventory through `readDailyProgressRepositories`; that inventory was
unavailable. Neither the registry nor the number of historical jobs proves its current membership.

| Registry repository / instance | Candidate required PR source | Last successful cutoff / current state |
|---|---|---|
| `craigoley/remudero` / `core` | `craigoley/remudero:prs:core` | Unknown; receipt and saved rows unavailable to this investigation |
| `craigoley/remudero-site` / `site` | `craigoley/remudero-site:prs:site` | Unknown; receipt and saved rows unavailable to this investigation |
| `craigoley/remudero-console` / `console` | `craigoley/remudero-console:prs:console` | Unknown; receipt and saved rows unavailable to this investigation |

**Requested cutoffs.** The installed `dailyWindow` reader gives these civil-midnight boundaries
in `America/New_York`. They describe windows to reconcile, not observed successful collections.

| Civil report date | Window start (UTC, inclusive) | Window end (UTC, exclusive) / required closed-day cutoff |
|---|---|---|
| 2026-10-26 | 2026-10-26T04:00:00Z | 2026-10-27T04:00:00Z |
| 2026-10-27 | 2026-10-27T04:00:00Z | 2026-10-28T04:00:00Z |
| 2026-10-28 (Yesterday at the investigation clock) | 2026-10-28T04:00:00Z | 2026-10-29T04:00:00Z |
| 2026-10-29 (Today at the investigation clock) | 2026-10-29T04:00:00Z | 2026-10-30T04:00:00Z |

For Today the requested cutoff is the actual collection job clock, capped at the window end;
that job clock is unknown here. Use each manifest job's `lastAttemptAt`, `lastSuccessAt` and
`nextDueAt`, and each revision's `generatedAt`, rather than substituting this investigation's
clock. Date aliases resolve at the reader's clock. Adjacent civil midnights, rather than a fixed
24-hour subtraction, also handle daylight-saving transitions.

**Verified mechanism, unverified runtime trigger.** In `collectDailyProgress`, a required PR source
is complete only when `readBoardClosedCollectionReceipt` validates its repository, clocks and
saved-row digest, its state is complete, and its last success reaches `min(job clock, window end)`.
Truncation records partial evidence; a failed attempt records unavailable evidence while retaining
the prior success. Missing or invalid receipts cannot certify saved rows. A configured unowned or
missing source remains not collected; invalid PR identities or clocks downgrade completeness.
These are distinct possibilities, none demonstrated as the live cause. A stale serving envelope
is another distinction: `readDailyProgressReport` judges required-source freshness at one hour,
so freshness alone does not prove report-window completeness.

Each pass revisits Today, Yesterday, seven prior civil days in total, and due historical closure.
Any incomplete required source in any selected date keeps job success from advancing; closure
advances only for consecutive complete closed days. Thus a historical gap can coexist with a
complete current-day source. Conversely, `closedThrough` initially defaults to two civil dates
before Today when no prior job exists: the inherited October 26 value alone does not prove that
October 26 was observed complete. Per-date revisions and receipts are needed to separate inherited
history from current collection gaps.

**Corpus and positive controls: unavailable.** No current corpus inventory, newest source timestamp,
digest reconciliation, or sampled report was available. PR #15244 is a provenance candidate for
the known fleet-PR control; its authoritative merge identity, timestamp, attribution and membership
in the saved report were not independently reconciled here. The independently reconciled sampled
report control is also outstanding. This is neither a zero-result sweep nor a source-complete
finding. Existing fixture checks exercise calendar and receipt semantics only; they cannot supply
these production controls or establish that every required source was read.

**Publication and activation remain separate.** `dailyProgressUnit` stages collection output;
`commitDailyProgressPublication` requires the ownership fence and matching base generation before
the manifest becomes authoritative. A staged generation alone is not publication evidence.
The inherited `view_disabled` reads identify a serving-switch boundary, not the state of the
retained reports or the cause of a source gap. Current hourly commits, rollover and authenticated
repository/consolidated reads remain unverified. Daily and the existing Console holds stay unchanged.

**Disposition.** No separate product repair is justified by the available evidence. Resume the
read-only reconciliation where the maintained readers can access authorized runtime evidence,
retaining failed observations and both positive controls. If all required cutoffs and sampled
reports reconcile, close the source-gap hypothesis and examine publication/activation separately.
W1-T10829 already owns the memory mechanism; W1-T10898 owns gateway responsiveness, and
CONSOLE-T143 remains held per the task record. None is evidence of a PR-source cutoff repair;
do not duplicate them or release a hold from this finding.

Bounded references: `.remudero/daemon-instances.yaml`; the W1-T10985, W1-T10829 and W1-T10898 task
records; `src/lib/daily-progress-calendar.ts` (`dailyWindow`, `nextDailyDue`);
`src/lib/daily-progress-collector.ts` (`readDailyProgressRepositories`, `collectDailyProgress`);
`src/lib/board-snapshot-cache.ts` (`readBoardClosedCollectionReceipt`);
`src/lib/daily-progress-store.ts` (`readDailyProgressManifest`, `readDailyProgressRevision`,
`commitDailyProgressPublication`); `src/lib/read-model-slow-lane.ts` (`dailyProgressUnit`);
`src/lib/daily-progress-view.ts` (`readDailyProgressReport`); and the serving-switch contract above.
