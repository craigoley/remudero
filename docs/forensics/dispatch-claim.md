# dispatch-claim.ts forensics

Dispatch-claim measurements and the archived design history of `src/lib/dispatch-claim.ts`.

The historical sections beginning at “Module header” contain the forensics and design arguments removed from
`src/lib/dispatch-claim.ts` when its comments were compacted to the plain-language standard.
Every historical block is the removed text verbatim, marker characters stripped and nothing else
changed. Headings name the symbol the text explained; the code keeps a one-line `Why:` pointer
where the history mattered. Base revision: origin/main at
4500257d7225d5e77874e3d7405c31c4c9ab1e9d; the line numbers below are that revision's.

## dispatch-claim-count-measurement

Measured window: **[2026-12-10T05:38:30.624Z, 2026-12-17T05:38:30.624Z)**
(start inclusive, end exclusive). Source inspected at checkout revision
`15e21a203750c0a598f554deb50b8596bdb9f7d8`, equal to local `origin/main` at initial inspection (behind: 0).

The measurement reads `.rmd-evidence/W1-T13675.ledger.ndjson` and checks its coverage receipt,
`.rmd-evidence/W1-T13675.summary.json`. These are host-supplied, uncommitted evidence.
The receipt reports reading the host ledger union: `state/ledger.ndjson` (1 live file),
`state/ledger.*.ndjson` (0 plain archives), and `state/ledger.*.ndjson.gz` (97 gzip archives),
with no unread archives. Individual archive filenames are not provided by the receipt;
this is extraction coverage reported by the host, not an independent host filesystem census.

Count `run.start` rows by their **`type`**, join to `dispatch.claim` rows by exact `run_id`,
and require the literal boolean `proceed === true`. A claim row records a decision, not
necessarily successful acquisition. In particular, `worker_role: implementer` also appears
on recon starts and is not the implement population selector.

| Start type | Starts | With claim row | With proceed true | With false only | No claim row |
| --- | ---: | ---: | ---: | ---: | ---: |
| implement | 156 | 156 | 150 | 6 | 0 |
| recon | 178 | 176 | 176 | 0 | 2 |
| diagnose | 30 | 30 | 30 | 0 | 0 |
| triage | 145 | 0 | 0 | 0 | 145 |
| retro | 13 | 0 | 0 | 0 | 13 |
| **Total** | **522** | **362** | **356** | **6** | **160** |

Positive controls: 884 parsed rows = 522 starts + 362 claim decisions. There are no duplicate
start run IDs, duplicate claim run IDs, unmatched claims, or rows outside the window.
Newest selected row: `2026-12-17T05:38:24.607Z`, 6.017 seconds before the end.
The zero implement no-claim count therefore answers a join over an observed population of
156 implement starts; it does not assert that every possible implement path takes a claim.
Both sides of the join are restricted to this window; claims outside it are not measured.

Reproduce the counts from the retained extraction (run from the repository root):

```js
const fs = require("node:fs");
const receipt = JSON.parse(fs.readFileSync(".rmd-evidence/W1-T13675.summary.json", "utf8"));
const rows = fs.readFileSync(".rmd-evidence/W1-T13675.ledger.ndjson", "utf8")
  .trim().split("\n").map(JSON.parse);
const starts = rows.filter(r => r.step === "run.start");
const claims = rows.filter(r => r.step === "dispatch.claim");
for (const type of [...new Set(starts.map(r => r.type))].sort()) {
  const population = starts.filter(r => r.type === type);
  const joined = population.map(s => claims.filter(c => c.run_id === s.run_id));
  console.log(type, {
    starts: population.length,
    withClaim: joined.filter(c => c.length > 0).length,
    proceedTrue: joined.filter(c => c.some(r => r.proceed === true)).length,
    falseOnly: joined.filter(c => c.length > 0 && c.every(r => r.proceed === false)).length,
    noClaim: joined.filter(c => c.length === 0).length,
  });
}
console.log({ rows: rows.length, starts: starts.length, claims: claims.length,
  newest: rows.map(r => r.ts).sort().at(-1),
  outOfWindow: rows.filter(r => r.ts < receipt.windowStart || r.ts >= receipt.windowEnd).length,
  duplicateStarts: starts.length - new Set(starts.map(r => r.run_id)).size,
  duplicateClaims: claims.length - new Set(claims.map(r => r.run_id)).size,
  unmatchedClaims: claims.filter(c => !starts.some(s => s.run_id === c.run_id)).length });
```

## no-claim-run-paths

Call sites below were read at the measurement revision, not inferred from lane names alone.
Counts are starts lacking a claim row in the selected window, grouped by their start route.

| Run path | Start call site in `src/` | No-claim count in window |
| --- | --- | ---: |
| Triage: `triageCommandLocked`, separate lane worktree/spawn path | `src/run-task.ts:35156` | 145 |
| Retro: `retroCommand`, separate lane worktree/spawn path | `src/run-task.ts:23864` | 13 |
| Generic `runTaskBody`, start emitted before claim setup | `src/cli/commands/run-task-verb.ts:5475` | 2 recon; 0 implement; 0 diagnose |

The generic path reaches claim acquisition at `src/cli/commands/run-task-verb.ts:5933`
(`mintAnchor`), attempts it at line 5934, and emits `dispatch.claim` at line 5944 with the
`decideDispatchClaim` result. The production producer of `proceed` is that decision at
line 5939, implemented in `src/lib/dispatch-claim.ts:53` (created yields true).
Triage and retro do not pass through this generic claim site.

Generic starts can end before that site through a pending scope amendment (return at
`src/cli/commands/run-task-verb.ts:5506`), settings rendering/validation (lines 5710–5716),
containment refusal (return at line 5836) or rethrow (line 5841), isolation refusal (return at
line 5907) or rethrow (line 5911), or failure in clone/claim setup (lines 5924–5943).
An exception between start and claim, or process termination by the host, can also leave
only a start. These are possible exits of the generic route, not independently counted
observed causes: the extraction selects only starts and claims, excluding verdicts and
probe/error events. No count per individual guard or termination cause can be derived.

The two generic no-claim starts are both recon:

- `W1-T15143-1797153462588`, at `2026-12-13T09:18:26.211Z`.
- `W1-T15347-1797153463679`, at `2026-12-13T09:18:28.787Z`.

Their exact exit causes remain unassigned. Attributing either to containment or isolation
would exceed this evidence. The measured route counts reconcile to all 160 no-claim starts
(145 + 13 + 2), with none in the implement population.

## Module header

### Base lines 5-39 — lib/dispatch-claim.ts — the SAME

lib/dispatch-claim.ts — the SAME cross-host git-ref-CAS family (W1-T509's `refs/rmd-id/`,
W1-T1132's `refs/rmd-triage/`) pointed at a second rung (W1-T1268).

THE GAP. `isDispatchEligible` (src/lib/drain.ts) decides in-flight from ten probes; the two
concurrency-bearing ones (`isOpenPr`, `hasPushedRunBranch`) both read a PUBLISHED artifact — an
open PR or a pushed `run-<id>-<epoch>` branch. Neither exists at the moment a lane, OR AN
OPERATOR dispatching beside the fleet, decides to start a task. Two starts inside that window
both read nothing published and both spend a run — MEASURED 2026-08-23:
TWO LANES — #2625 and #2626 — branched 53.776 SECONDS apart, both having correctly found no
open PR, no pushed branch, and no inflight lock (the same-host guard, `inflight-lock.ts`,
cannot see a foreign host's pid — that is the strictly cross-host, strictly pre-artifact gap
this closes).

WHAT THIS ADDS, AND WHAT IT DOES NOT. A claim is taken BEFORE any spend — see `run-task.ts`'s
dispatch-claim seam — the same position `decideTriageClaim` occupies ahead of the Architect
call, and for the identical reason: a probe that reads PUBLISHED work cannot see work (or an
operator's own dispatch) that has published nothing yet. It REPLACES none of the ten probes
(`isMerged` is terminality; `isOpenPr`/`hasPushedRunBranch` keep their own stale-credit and
closed-unmerged duties, unchanged) and it does NOT widen `inflight-lock.ts`, which is
same-host by design (`isHolderStale` puts host first, W1-T396) and stays that way — a second
host cannot ask whether a pid on the first is alive, which is exactly why that lock could
never have been widened into this.

MIRRORS `auto-triage.ts`'s triage claim STRUCTURALLY, not by import: same substrate (an orphan
`commit-tree` over the empty tree, pushed with a PLAIN refspec so a second writer is
structurally a non-fast-forward), same `classifyPushFailure` (imported, not re-derived — two
copies of "is this contention or an unreachable remote" is two places for it to drift), same
three-outcome attempt / three-arm release shape, and NO TIME-BASED EXPIRY of any kind. A
SEPARATE ref namespace (`refs/rmd-dispatch/`, not `refs/rmd-triage/`) because the obvious noun
is already taken twice over: "claim" belongs to `plan/claims.yaml`'s falsifiable assertions
(a red claim means the plan is lying), and "reconcile" belongs to the escalation-issue
lifecycle. The rung-qualified compound — `dispatchClaimRef`, never a bare "claim" — is the
repo's own existing disambiguator, the same one `triageClaimRef` already uses.

## ClaimAnchorIdentity

### Base lines 113-119 — The anchor's timestamp VERBATIM, carried

The anchor's timestamp VERBATIM, carried alongside the parsed ms so the decision below can
render it without constructing a `Date`. Two reasons, and the second is the load-bearing
one: (1) `decideDispatchClaimRelease` stays provably clock-free — W1-T2446's guard forbids
`Date.now`/`new Date(`/timers inside it, and that guard is protecting a real property, not
a style; (2) a forensic line should quote what the anchor ACTUALLY says, not a value
round-tripped through a parser that could normalise it.

## ClaimantLivenessProbe

### Base lines 137-151 — This process's own PID-namespace identity

This process's own PID-namespace identity, as `decideDispatchClaimRelease`'s
`dead-claimant` arm needs it. Every field is supplied by the caller's seam so the decision
stays pure and both negative cases below are testable without a second container.

⚠ `namespaceBootMs` IS THE PID NAMESPACE'S OWN INIT START, NOT `/proc/uptime` — MEASURED
2026-09-03 and this is the trap the design note warned about: `/proc/uptime` is NOT
namespaced. Read inside the daemon container it returned 27884.08s against the host's
27884.02s — the HOST's boot (10:52:57Z), not the container's start (11:37:56Z). A predicate
built on it would compare a claim against the wrong epoch entirely. `stat -c %y /proc/1` is
wrong too (it read 17:27:50Z for a container started at 11:37:56Z — proc-entry access time,
not process start). The correct reading is `/proc/stat`'s `btime` plus `/proc/1/stat` field
22 (starttime, in CLK_TCK ticks), which reconstructs docker's own `StartedAt` to within the
one-second rounding of integer ticks — see `readNamespaceBootMs`.

## decideDispatchClaimRelease

### Base lines 170-219 — PURE. The three-arm release, in order

PURE. The three-arm release, in order, with NO TIME-BASED EXPIRY — mirrors
`decideTriageClaimRelease` exactly; see that function's own doc for why a timer is refused
("a claim that outlives its lane is a visible ref an operator can drop; a claim that expires
under a running lane re-opens the exact race this exists to close").

 1. HOLDER — the run that took the claim drops it when done, in a `finally`, success or not.
 2. EVIDENCE — `evidenceObserved` is the CALLER's own predicate, exactly what `isMerged`,
    `readLiveState`/`isLiveMergeCredited` and `closedUnmergedRunBranches` already read at the
    dispatch rung (`isDispatchEligible`, src/lib/drain.ts) — this module supplies no new
    probe, it re-uses theirs. A claim whose task is demonstrably done is demonstrably stale,
    so any host may drop it; no liveness question is asked because none can be answered.
 3. DEAD-CLAIMANT (W1-T2784) — the ONE cross-host-shaped case that IS decidable, and the case
    that was producing permanent claims. See below.
 4. OPERATOR — anything else. Cross-host liveness is NOT decidable in general (the reason
    `isHolderStale` refuses to widen into a cross-host question at all, W1-T396), so the
    honest answer is a person, not a guess.

── WHY ARM 3 EXISTS, AND WHY IT IS NOT A WEAKENING OF ARM 4 ────────────────────────────────
MEASURED 2026-09-03: `refs/rmd-dispatch/W1-T2631` was minted `490780@5670f73af4f4` at
03:52:05.691Z. Its run reached recon, built a prompt, spawned an implement worker (worker.state
rows to 04:02:47Z) and then stopped — no verdict row, no release. The container it named was
still running under the SAME id, so every later lane read the ref as held by a live peer and
refused. Four refusals cost $2.3421 in preflight alone (the probes run BEFORE this check), and
W1-T2631/W1-T2636 together burned $37.6891 across 122 blocked verdicts and zero completions.
The operator had to clear four refs by hand.

ARM 4'S REASONING IS CORRECT AND UNCHANGED FOR EVERY OTHER SHAPE. "Cross-host liveness is not
decidable" is true when the anchor names a host this process is not. What arm 3 adds is the
narrow case where the question is not cross-host at all: the anchor names THIS host, and the
claim predates THIS PID namespace's own init. A process cannot outlive the namespace that
contains it, so a claimant minted before pid 1 started is provably gone — no liveness guess,
no timer, no elapsed-time threshold.

WHY BOOT TIME IS PRIMARY AND PID ABSENCE ONLY CONFIRMS. Pid liveness alone has a reuse hazard:
a recycled pid reads ALIVE and errs safe, but reading a pid as ABSENT is only sound if it could
not have been reused, which is exactly what a namespace restart guarantees and nothing else
does. So the boot comparison carries the proof and `pidPresent` is required to AGREE — both
must hold. A pid that reappeared under a recycled number after the restart therefore blocks the
release, leaving the operator arm to handle it: a false negative (the stuck claim persists,
today's behaviour) is the safe direction, a false positive is the duplicate dispatch W1-T1265
measured at 53.776 seconds apart.

THE HOST EQUALITY IS THE LOAD-BEARING GUARD. Without it, a claim minted on the Mac mini would be
compared against the Azure container's boot clock — two unrelated epochs — and a mini claim older
than the container's last restart would be released out from under a live lane. `localHost` is
the same `hostname()` value `mintAnchor` writes, so the comparison is like-for-like or it does
not happen at all. It also keeps the pid comparison meaningful: same host ⇒ same PID namespace
⇒ `/proc/<pid>` is answering about the pid the anchor actually named.

## lastAttemptStderr

### Base lines 279-290 — W1-T2552: git's OWN stderr from the most recent

W1-T2552: git's OWN stderr from the most recent `attempt`, or `undefined` when the last
attempt succeeded or none has run. OPTIONAL so every existing fake still satisfies this
interface unchanged — a reserver that does not implement it simply yields a refusal worded
exactly as it is today.

WHY THIS EXISTS. `classifyPushFailure` collapses every non-contention failure to the
single word "unreachable", and the refusal below then said "cannot reach origin" and threw the
message away. MEASURED 2026-08-30: the real stderr was `fatal: could not read Username for
'https://github.com': No such device or address` — a MISSING CREDENTIAL HELPER, not an
unreachable remote — and recovering that one line took an hour of bisection precisely because
the gate had already discarded it. A refusal that names its own cause is the whole fix.
