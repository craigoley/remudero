# W1-T17204 authoritative declarations

Run `W1-T17204-1797490425107` (head `6e4f1940f1b7d4da518e70a40f96327e8d314820`) filed a
follow-up saying its scope report treats its file list as provisional. This document
retrieves the authoritative declarations the report names from the remudero-ops filing
source and compares them with the report.

## Verbatim scope report quote

This document contains a verbatim scope report quote section (this one).

The scope report is `docs/research/recon-review-owner-lifecycle.md` as it stood at the run
head (landed by core PR #22363, W1-T15675). Its `## Scope verdict` section, lines 97-115,
reads verbatim:

```text
The minimal proposed source-and-regression scope for that pending-owner repair is:

src/lib/review.ts
src/cli/commands/review.ts
test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts

Use the existing CLI suite to exercise both the ledger and GitHub-status ownership
branches with a real other-process hold that ends while its process survives. Preserve
the live-holder, nested-hold, dead-owner, unknown-owner and status-history-race controls.
The shared hold primitives already exist; `src/lib/sweep.ts` need not join solely to
reimplement them. Existing fix-dispatch tests remain preservation checks.

This list is a proposed minimum for the pending-owner repair, not a reconstruction of
an unavailable task declaration. Neither the originating record nor a proposal declaring
its complete files list is present under `plan/` in this checkout. The W1-T15111 labels
in source/tests establish the neighboring fix-dispatch repair, not the missing task's
identity or declared scope. An exact files-list amendment requires that declaration;
this recon neither invents it nor authorizes source changes.
```

The run's ledger row `report.followups` carries the follow-up text: "Retrieve the
authoritative task and proposal declarations from their filing source, because the retained
scope report expressly treats its file list as provisional."

## Ids named

The report at the run head names one task id: `W1-T15111`. It names no proposal id; it
refers only to "a proposal declaring its complete files list" without an id. The report's
own task id is `W1-T15675`, and its originating follow-up names `W1-T15005` (the owning
task). All three are pinned below.

## Pinned declarations

This section has a pinned or unreadable line for each named id.

Source: sibling checkout `/home/node/Remudero/repos/remudero-ops`, read with
`git -C <ops> show <commit>:<path>`. Pinned catalog commit
`b8effaf629b22a0061c574c4a725ab5c38f2202b` (2026-12-19, "chore(review): land failed
ops-task review findings (#5082)"). Each blob is byte-identical at the earlier commit
`c06e9c9d69852e60c5d5b3bf9f98e4a137c3ce67` that W1-T17204's merged document pinned.

- pinned: W1-T15111 at `b8effaf629b22a0061c574c4a725ab5c38f2202b`,
  path `plan/tasks.d/W1-T15111-a-fix-child-sees-a-review-live-in-any-process-before-it-dispatches.yaml`,
  blob `6bb97b18545bbd99dca9cafaacc273be685c94bd`, `status: merged`.
- pinned: W1-T15675 at `b8effaf629b22a0061c574c4a725ab5c38f2202b`,
  path `plan/tasks.d/W1-T15675-recon-name-the-cross-process-review-owner-lifecycle-defect-and-rule-whet.yaml`,
  blob `4317308d62d805e5ed0062d0594f57ba9c9c5662`.
- pinned: W1-T15005 at `b8effaf629b22a0061c574c4a725ab5c38f2202b`,
  path `plan/tasks.d/W1-T15005-the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.yaml`,
  blob `3dd3c21b8b7a9e97552e515f7361657d1d9b547f`, `status: merged`.
- no proposal id named: the report names none, so there is no proposal record to pin. No
  unreadable verdict applies; every named record was readable with no error.

Authoritative `files:` lists, in record order:

```text
W1-T15111
src/lib/sweep.ts
src/run-task.ts
src/lib/review.ts
test/sweep/a-fix-child-sees-a-review-live-in-any-process-before-it-dispatches.test.ts

W1-T15675
docs/research/recon-review-owner-lifecycle.md

W1-T15005
src/lib/sweep.ts
src/lib/board.ts
test/console-api/board/the-console-shows-a-fix-waiting-on-a-review.test.ts
test/sweep/the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.test.ts
src/cli/commands/review.ts
src/lib/run-child.ts
src/lib/ledger.ts
```

## Difference against report

This document has a difference against report section (this one).

The report's list is the three-path "proposed minimum" above; it declares itself not a
task declaration. Compared with each authoritative list:

- against W1-T15005 (the owning task): report-only paths are `src/lib/review.ts` and
  `test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts`. Authoritative-only
  paths are `src/lib/sweep.ts`, `src/lib/board.ts`, `src/lib/run-child.ts`,
  `src/lib/ledger.ts`, the console-api board test and the sweep test. Shared path:
  `src/cli/commands/review.ts` only. The report's scope verdict that `src/cli/commands/review.ts`
  must join the declared files is therefore already true of W1-T15005.
- against W1-T15111 (the only id the report names): report-only paths are
  `src/cli/commands/review.ts` and the new `test/review/...` regression test.
  Authoritative-only paths are `src/lib/sweep.ts`, `src/run-task.ts` and the sweep test.
  Shared path: `src/lib/review.ts` only. The report correctly calls it the neighbouring
  fix-dispatch repair, not the missing task.
- against W1-T15675 (the report's own recon task): the declared list is the single doc
  `docs/research/recon-review-owner-lifecycle.md`; none of the report's three proposed
  repair paths appear in it, as expected for a read-only recon.

The provisional list is therefore not any task's declaration: it is a proposal for a
pending-owner repair that no pinned record declares.
