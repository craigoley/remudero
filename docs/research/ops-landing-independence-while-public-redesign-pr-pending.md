# Ops landing independence while a public redesign PR is pending

Public redesign waits currently block new ops redesign submissions. Run ops submissions independently,
while preserving their existing landing safeguards and one shared Architect candidate budget.

This is a source review of the checkout on 2026-12-16, not a measurement of live PRs or deployment
state. Citations below name repository files and physical line ranges in this checkout.

## ops-landing-current-behavior

Both a pending public redesign PR and a waiting public landing hold **new ops redesign submissions**
today. Outcome tracking is separate; submission scheduling is coupled. The production path is:

1. `src/run-task.ts:28327-28337` constructs the real `productionPlanGardenOps`, installs
   `redesignOpsLandTaskFiles`, supplies the Architect's `judgeText`, passes the ops seam into
   `redesignGardenSpec`, and awaits both the garden pass and `ops.settled()`.
2. `src/lib/gardener.ts:1543-1549` reads any waiting landing first, then reads the pending PR's
   state. `src/lib/gardener.ts:1555-1560` clears a merged or closed decision PR before planning.
   Redesign's amend, retire and split classes are review/decision judged
   (`src/lib/redesign-gardener.ts:1143-1149`; `src/lib/gardener.ts:1135-1137`).
3. On passes that reach inventory, `src/lib/redesign-gardener.ts:1153-1159` reads the ops catalog,
   accepts only an `ok` snapshot, builds the combined plan, and calls `redesignInventory`.
   The actual producer reads the configured destination and API snapshot, rejects duplicate public
   task IDs, checks the pin and reads sole-task shard bytes at that pin
   (`src/lib/plan-gardener.ts:685-720`). This is a production input, not a fixture-only seam.
4. After inventory and pending judgment, `src/lib/gardener.ts:1623-1637` either returns for a
   trusted unchanged action fingerprint or makes an empty plan when **either** `state.pending`
   **or** `state.waiting` remains. This check does not distinguish public from ops actions.
5. `src/lib/gardener.ts:1692-1703` calls the spec's `apply` only for a nonempty draft with an
   acting class. Ops inputs are submitted only inside that `apply`, through
   `opsSeam.land(inputs, readOps.pin)` (`src/lib/redesign-gardener.ts:1184-1187,1222-1239`).
   Thus the empty plan produces neither an ops submission row nor an ops landing call.
6. The actual ops landing uses its configured destination and sealed landing machinery
   (`src/lib/plan-gardener.ts:660-670,722-740`). The public hold above prevents reaching this
   submission point; it is not an ops PR-state check.

Public accounting already excludes ops actions: `pendingTargets` filters with `isPublic`, and the
scorecard's signatures and evidence keys come only from public actions
(`src/lib/redesign-gardener.ts:1087,1175-1182`). Ops-only application returns no public landing
when `landed` is empty (`src/lib/redesign-gardener.ts:1242-1245`). The settled set separately unions
public pending/declined targets, public landed scorecards and ops held records
(`src/lib/redesign-gardener.ts:1052-1062`). Separate accounting therefore does not imply independent
scheduling.

The hold concerns new submissions from this redesign pass. It does not cancel an ops call already
submitted: production collects those promises and awaits them via `settled`
(`src/lib/plan-gardener.ts:728-740`; `src/run-task.ts:28337`).

## ops-landing-hold-cost

**Pending public PR:** observing merge credits its class; observing close debits it and remembers
its declined targets (`src/lib/gardener.ts:1555-1559,1128-1132,117-121`). An open decision PR has
a 24-hour backstop from `pendingRecordedAt` (`src/lib/gardener.ts:1084-1085,1125-1126`). New pending
decisions receive that stamp on filing (`src/lib/gardener.ts:1814-1815`); legacy open records start
it when next observed (`src/lib/gardener.ts:1550-1552`). On release the pass attempts to close the
PR if a close port exists, logs failure if necessary, and frees the pending state regardless of
that close outcome (`src/lib/gardener.ts:1593-1619`).

That is a release eligibility bound, not a wall-clock service guarantee: the pass must execute and
reach judgment. An unreadable/unknown PR state is still waiting and does not meet the **open**
backstop condition (`src/lib/gardener.ts:1549,1125-1128`). Inventory runs before timed release and
can fail first (`src/lib/gardener.ts:1575-1595`). Pending-watch pacing also controls when the next
pass is due (`src/lib/gardener.ts:1379-1388`). Consequently a healthy, observed open PR holds the
lane until merge, close or the first successful eligible backstop pass; unknown state or failures
can extend it beyond 24 hours.

**Waiting public landing:** each pass reads matching staged files. Any matching file without a
PR URL preserves the wait; a recorded URL converts waiting into pending; no remaining matching
files clears it (`src/lib/gardener.ts:1830-1843`). This function never compares `since` to a
timeout. Thus there is no gardener-level maximum waiting duration: it lasts until that queue
observation changes. Conversion starts the decision pending clock, so queue time can precede
another 24-hour open-PR backstop (`src/lib/gardener.ts:1841-1842,1084-1085`). Both kinds of public
hold block new ops amendments, retirements and splits through the same empty-plan condition
(`src/lib/redesign-gardener.ts:1145-1148`; `src/lib/gardener.ts:1631-1637`).

**Repeated Architect spend:** yes, eligible work can be asked again and discarded during either
hold. Inventory is not unconditional on every daemon poll: the unchanged cheap fingerprint
returns early (`src/lib/gardener.ts:1570-1580`). Redesign's fingerprint includes plan mtimes and
an hourly ledger bucket (`src/lib/redesign-gardener.ts:1151`;
`src/lib/plan-gardener.ts:458-461`; `src/lib/gardener.ts:1252-1256`). A changed bucket or plan input
can therefore admit another inventory while the hold persists.

Inventory asks about at most two candidates per pass, with one possible amendment-repair call
(`src/lib/redesign-gardener.ts:56-58,828-846,873-876`). Candidate dedup checks recorded judgments,
settled signatures/evidence keys and shard markers (`src/lib/redesign-gardener.ts:376-395`).
Successful amend/retire/split outcomes are deliberately not written as judged rows; their landing
must record acceptance (`src/lib/redesign-gardener.ts:950-955`). If the shared planner drops those
actions, no submission holds their signatures. Even an unchanged action fingerprint is checked
only **after** inventory, so it cannot recover the spend already incurred
(`src/lib/gardener.ts:1580-1589,1623-1632`). The same still-eligible amendment can be asked again
on a later admitted inventory. This does not mean re-asking the public action already held by its
pending targets or landed scorecard (`src/lib/redesign-gardener.ts:1052-1062`).

## ops-landing-independence-verdict

**Recommendation: run ops redesign submissions independently of public pending and waiting
landings.** The production path already provides separate destination, pin, outcome and signature
tracking; blocking it on public review adds queue latency and can waste repeated Architect work
without an ops-specific safety judgment (path and cost evidence above). This report changes no
runtime behavior. A later implementation must preserve these existing behaviors in the named files:

| File | Behavior to retain when separating scheduling |
| --- | --- |
| `src/lib/gardener.ts` | Public pending/waiting serialization, decision merge/close feedback, declined targets, and timed release (`1555-1559,1631-1637,1122-1132,1830-1843`). Independence must not open duplicate public PRs. |
| `src/lib/redesign-gardener.ts` | One combined two-candidate budget and at most one amendment repair (`56-58,844-846,873-876`), rather than two independent inventories each spending that allowance. Filter held and declined evidence before asking (`376-395,1052-1062,1171-1175`). |
| `src/lib/redesign-gardener.ts` | Public-only pending targets and scorecard signatures (`1175-1182`), including landed scorecard dedup after the public 24-hour release (`1054-1062`). A public close must not decline an ops proposal. |
| `src/lib/redesign-gardener.ts` | Log only submitted ops records, with path/content hash, signatures, evidence keys and pin (`173-174,1222-1233`). Keep held outcomes for landed, queued and own-byte refusals; release unjudged timeouts, main-red/probe failures, moved records and unstaged inputs (`186-197`). Preserve throw releases and later path-only releases (`211-223`). |
| `src/lib/redesign-gardener.ts` | Preserve per-record chronological outcome folding and the two-hour lost-submission fallback (`50-51,259-280`). A held/declined record must not be resubmitted merely because public state clears; a released record must remain retryable. |
| `src/lib/redesign-gardener.ts` | Preserve atomic split inputs and reservation before submission against the ops landing branch (`1088-1113,1140,1161-1167`). |
| `src/lib/plan-gardener.ts` | Preserve destination isolation, snapshot-pin reads, duplicate-ID refusal, sole-task shard restriction (`685-720`), and the unmoved-record preflight using public code and candidate plan proofs (`623-627,660-670`). Independence must not overwrite a record changed since the pin. |
| `src/run-task.ts` | Keep the real Architect, ops read/land seam, sealed outcome wrapper, split minter and awaited `ops.settled()` wired into production (`28327-28337`). A new independent entry point must receive these runtime producers. |

The key risks are duplicate submissions if signature tracking is bypassed, doubled Architect spend
if inventories are split, lost declines if public and ops feedback are mixed, and permanently stuck
or prematurely retried ops work if held/released outcomes are collapsed. The preservation map above
identifies the existing mechanisms that separate those cases.

Run independently with those behaviors retained: ops readiness should be decided by its own pinned
record and landing outcome, while public review continues on its existing lifecycle.
