# W1-T15495 record custody

W1-T15495 is a task reference in the retained retro evidence; its original record and its alleged worktree-only artifact could not be recovered.

Inspected 2026-12-15. Repository references below use the supplied checkout
revision `bfa91dcaed9d094af99e01b12d8839b9f26ad65f` (reported HEAD and cached
`origin/main` by recon). Git operations are reserved to the harness in this
run. Commands marked **recon** quote the supplied recon, not a new execution;
commands marked **reproduce** were not executed. Local reads and GitHub
connector fetches at the pinned revision were performed here. No fresh fetch
or behind-count measurement was performed, so this is not a claim about the
latest remote main or the installed host's current cleanup eligibility.

## W1-T16561 task record location

- W1-T16561-record-path-result: recovered in `craigoley/remudero-ops` at `plan/tasks.d/W1-T16561-custody-check-for-a-triage-incident-record-that-exists-only-in-its-workt.yaml`
- W1-T16561-report-path: docs/forensics/w1-t15495-record-custody.md

W1-T17178 verified the ops-shard path and the public-report path recorded
below, against the pinned ops shard and the public merge commit.

At public revision `6274460de230671c4a290aff2687d58ed2b55580`, a search
of `plan/tasks.yaml` and `plan/tasks.d/` found no W1-T16561 entry and did
find the W1-T10000 control. The
[pinned ops shard](https://github.com/craigoley/remudero-ops/blob/1ab97c92c9e1b47f40829192b01f3aadf2af4d8e/plan/tasks.d/W1-T16561-custody-check-for-a-triage-incident-record-that-exists-only-in-its-workt.yaml)
contains `id: W1-T16561` in blob `49ebb1d0d5935a82b97dbd38877e9d3ae0e46625`.
The same path and ID were verified at the merge commit of
[ops filing PR #3767](https://github.com/craigoley/remudero-ops/pull/3767).

The shard lists this report as its deliverable.
[Public PR #22295](https://github.com/craigoley/remudero/pull/22295)
published it in merge commit `3c2e9e61a1563dafd47fc81c61312ac93479d49e`,
which carries the `Remudero-Task: W1-T16561` trailer. The report had blob
`54eaf1f6c8854307c52e9a69ae8f577dc8235656` at both that merge and the
inspected public revision. The original W1-T15495 record and its alleged
worktree-only artifact remain unresolved.

## Identity and premise

The local search, before creating this note, was:

```text
rg -n 'W1-T15495|W1-T16561' plan docs
plan/proposals.d/P68-recon-dispatched-without-record.yaml:6: ... W1-T15495 ...
plan/proposals.d/P88-pre-push-verbs-workers-cannot-run.yaml:5: ... W1-T15495 ...
```

The output above abbreviates the two long matching comment lines. Neither ID
occurred in `plan/tasks.yaml`, `plan/tasks.d/`, `plan/feedback/` or the existing
docs. `rg --files plan/tasks.d | wc -l` returned `5350`; W1-T243 in
`plan/tasks.yaml:3430` is a positive control that the plan corpus was readable.
The requested custody note did not exist locally, and a pinned GitHub fetch
of its path returned HTTP 404. Thus its four acceptance greps did not already
pass against the supplied main revision.

Importantly, W1-T15495 **does occur on origin/main as a reference**:
[P68 at the inspected revision](https://github.com/craigoley/remudero/blob/bfa91dcaed9d094af99e01b12d8839b9f26ad65f/plan/proposals.d/P68-recon-dispatched-without-record.yaml)
was successfully fetched independently through the GitHub connector. Its
lines 5–10 identify W1-T15495 among tasks whose recon reported an absent task
path, explaining that the path named a catalog record outside the checkout.
P88 independently records worker execution limitations for the same task.
This contradicts the premise that the ID is absent everywhere in the plan.

Classification: the retained evidence identifies a **task ID**, not a
feedback-entry ID or a ledger sequence. Its task body is not in the public
plan corpus inspected here. `src/lib/ops-catalog-source.ts:650` supplies
`tasks.d/` labels for catalog blobs; absence from this checkout does not prove
mis-minting. No mint receipt was recovered. The feedback generator at
`src/lib/feedback.ts:662` emits `fb-<epoch-ms>-<hex>`, while explicit IDs are
also supported at line 1094; spelling alone therefore cannot exclude an
explicit feedback ID. The actual feedback corpus contains no W1-T15495 entry.
The recovered incident ledger excerpts have no `seq` field. There is no
evidence equating the number 15495 with one of their rows. The claim about
being above the open-task index is neither a namespace test nor a recovered
historical observation.

Reproduce the distinction between an ID mention and a task record:

```sh
git grep -n -F W1-T15495 origin/main -- plan docs
git ls-tree -r --name-only origin/main -- plan/tasks.d plan/feedback
```

These are reproduction commands, not fabricated git output. The first is
expected to expose the P68/P88 mentions at the inspected revision; the second
requires inspecting names and contents, not assuming any numeric match is a
task record. The original W1-T15495 record's contents and artifact path remain
unknown. No association with the incident below was established.

## Published incident candidate and authorship

Recon identified `docs/forensics/triage-incident-901cace1adefcf4b.md` as a
candidate. Its **recon** custody command and reported result were:

```text
git ls-tree origin/main -- docs/forensics/triage-incident-901cace1adefcf4b.md
100644 blob 85ae3fcb897ef748a8f7a3cbb5ad3846ca77bfb5    docs/forensics/triage-incident-901cace1adefcf4b.md
```

This run independently fetched both that report and
`plan/feedback/incident-901cace1adefcf4b.yaml` from GitHub at the pinned SHA.
Both succeeded, providing a positive control for the missing custody-note
fetch. The feedback identifies `id: incident-901cace1adefcf4b`, timestamp
`2026-10-24T16:54:47.655Z`, `status: answered`, and
`answered_by: fb-1794927019304-4c13ec`. This incident is published at that
revision, rather than existing only in a TRIAGE worktree.

The connector also fetched the original report's
[commit 7bc4101a](https://github.com/craigoley/remudero/commit/7bc4101a128b200615dafb407b551e2e2b2fd0b8):
author `cao825`, authored `2026-11-08T22:59:15Z`, co-author Claude Sonnet 5.5,
task trailer W1-T11812, assignment `20059433-5559-4412-9763-8b1e852d81b3`.
The report is an investigation written after the two triage runs, not their
original feedback capture. The correction's
[commit 90aaef18](https://github.com/craigoley/remudero/commit/90aaef18d62a49f42ab302ce492bc8ddaed620f4)
names author Craig Oley and modifies the same report to the blob above.

Writer of the alleged W1-T15495 worktree-only record: **could not be found**.
Its creating run also could not be found. Do not substitute the report's
author, an assignment ID, or a triage run for that missing writer receipt.

The published report's correction quotes archived ledger rows for
`TRIAGE-incident-901cace1adefcf4b-1794148822712` and
`TRIAGE-incident-901cace1adefcf4b-1794149957761`. The first claims the incident
at 14:40:30.582Z on November 8, reports `pr_attribution_failed` at
14:46:17.333Z, and releases its holder claim at 14:46:25.881Z. The second
claims at 14:59:46.934Z, opens PR #17394 at 15:12:10.829Z and awaits CI at
15:12:25.501Z. These are triage/disposition receipts, not feedback-creation
or landing receipts. The correction names two rotated archives with 10,384
and 10,554 rows and positive controls within their timestamp spans. This run
read those quotations, not the original archives. The report's earlier
live-ledger-only negative result was superseded by that correction.

## Did landing run and fail?

**Unknown for W1-T15495.** No recovered receipt binds that ID to a feedback
path, creating run, `landFeedback` invocation or landing error. The host ledger
is outside this run's allowed filesystem reads. An unsearched or inaccessible
ledger is not an empty corpus. In particular, the incident's
`pr_attribution_failed` verdict concerns PR ownership and cannot be called a
`landFeedback` failure.

Current source does not support the premise that retry happens only on a
later capture. `captureFeedback` at `src/lib/feedback.ts:1016` writes first
and attempts `landFeedback` at line 1023. At
`src/lib/feedback-landing.ts:1556`, a supplied `stateRoot` makes that function
return without publishing; staged capture instead uses the queue.
`feedbackLandingSweepRungs` at line 1581 exposes boot and per-poll retries;
`src/cli/commands/daemon.ts:2373` constructs those rungs for the self target
with `repoRoot`, the configured state root and ledger logger. The daemon
consumes the retry callback at `src/lib/daemon.ts:4732` and `:8824`.
`logLandingSweep` at `src/lib/feedback-landing.ts:1706` emits
`feedback.landing_sweep`, including `error` on both pushed and quiet results.
These production paths establish retry opportunities, not that a particular
historical retry ran. A daemon at another root need not see a stranded copy.

For an authorized host investigation, the reproduction query is
`rmd ledger-grep 'W1-T15495'`, followed by a query for the recovered creating
run and feedback path. It was not run here because it would access the denied
host state. The reader must cover live, rotated plain and compressed ledger
forms, report file counts and timestamp limits, and establish a positive
control before interpreting zero matches. No source fix is justified by an
invented failure receipt.

## What could remove a local copy?

At this HEAD, `src/lib/worktree-retire.ts` is **shadow only**: it has no removal
port. Its verdict is `would-retire` with reason `fully-pushed` at line 222,
after its main-tree, namespace, age, claim and open-PR guards and a clean
status. It keeps uncommitted/untracked work as `dirty` at line 218 and keeps
unpublished commits as `unpushed-commits` at line 233. A later task-credit
trailer can instead yield `credited-by-trailer` at line 230. “Fully pushed”
means no commits absent from origin's remote refs, not merged onto main.
An unlanded but pushed copy can therefore qualify; a dirty copy cannot pass
this classifier. None of these shadow outcomes itself deletes anything.

Actual removal paths differ:

- `worktreeRemove` / `worktreeRemoveAsync` in `src/lib/worker.ts:7568` and
  `:7579` invoke `git worktree remove --force`. `pruneStaleRuns` at line 7989
  can force-remove eligible `run-*` trees after its PID/grace guards; it does
  not consult the shadow classifier's dirty/unpublished checks.
- `reapStaleWorktrees` at line 8468 checks review ownership, PID namespace,
  upstream branch, optional keep policy, activity, registration, locks and
  process working directories before `executeWorktreeRemoval` at line 8641.
  The removal primitive at line 8437 force-removes a registered worktree;
  line 8440 removes an eligible unregistered directory. Actual preservation
  depends on the caller's keep policy and observed state, not the existence
  of the separate shadow module.
- `deploy/rmd-host-cleanup.sh:1023` implements `retire_held_worktree`:
  eligible idle dirty/unpublished linked trees are saved and read back
  before retirement, with patches, bundles and untracked files. Calls at
  lines 1109 and 1123 cover those held states. A preservation failure keeps
  the tree. This can remove the original checkout while retaining a recovery
  copy; it does not establish that feedback was published. Mac preserve and
  retire behavior and its opt-in are documented in `deploy/mac/JANITOR.md`.

These are possible custody transitions, not proof any ran against the missing
record. No original worktree inventory, status, remote-publication check or
cleanup receipt was recovered, so present eligibility is unknown.

## Ownership and recommendation

W1-T243 owns the feedback commit bridge (`plan/tasks.yaml:3430`); it does not
own every task-catalog or worktree lifecycle artifact. The published incident
report belongs to W1-T11812 and its archive correction to W1-T12018. Its
correction assigns claim lifetime to W1-T6117. None of those establishes an
identity link to W1-T15495. Recommend **no implementation fix on this
evidence**: the published candidate needs no custody rescue, and the alleged
worktree-only record cannot yet be identified. Any later repair must first
recover its exact path, writer/run and landing outcome; this note does not
mint a task, change cleanup policy or assert a successful historical landing.
