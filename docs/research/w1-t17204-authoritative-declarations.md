# W1-T17204 scope report: authoritative declarations

Read-only retrieval for run `W1-T17204-1797490425107` (main-repo head
`6e4f1940f1b7d4da518e70a40f96327e8d314820`). Declarations were read from the sibling
`remudero-ops` checkout at catalog commit `305e7d5112e80451d9f20294778aa8c19cb29ffc`
with `git -C /home/node/Remudero/repos/remudero-ops show <commit>:<path>`.

## Verbatim scope report quote

The scope report is `docs/research/recon-review-owner-lifecycle.md` as the run retained it
(main commit `1b6b6f069a^`, before the run's own edit). Its provisional file-list statement,
verbatim:

```text
The minimal proposed source-and-regression scope for that pending-owner repair is:

src/lib/review.ts
src/cli/commands/review.ts
test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts
```

```text
This list is a proposed minimum for the pending-owner repair, not a reconstruction of
an unavailable task declaration. Neither the originating record nor a proposal declaring
its complete files list is present under `plan/` in this checkout. The W1-T15111 labels
in source/tests establish the neighboring fix-dispatch repair, not the missing task's
identity or declared scope. An exact files-list amendment requires that declaration;
this recon neither invents it nor authorizes source changes.
```

The run's `report.followups` row (research) says: "Retrieve the authoritative task and
proposal declarations from their filing source, because the retained scope report expressly
treats its file list as provisional."

## Ids named

The retained report names one task id by id: W1-T15111. It names the originating record and a
proposal only generically, with no id. The run's own edited report (`1b6b6f069a`) additionally
names W1-T15675 (recon) and W1-T15005 (owning task); the run's own task is W1-T17204.
No proposal id is named anywhere in either version, so no proposal declaration can be pinned.

## Pinned declarations

Catalog commit for all reads: `305e7d5112e80451d9f20294778aa8c19cb29ffc` (remudero-ops main).

- pinned: W1-T15111 at `305e7d5112e80451d9f20294778aa8c19cb29ffc:plan/tasks.d/W1-T15111-a-fix-child-sees-a-review-live-in-any-process-before-it-dispatches.yaml`, blob `6bb97b18545bbd99dca9cafaacc273be685c94bd` (last changed in `e81be9b2c1d8130dd91ae19a65f3dbbca61279be`)
- pinned: W1-T15675 at `305e7d5112e80451d9f20294778aa8c19cb29ffc:plan/tasks.d/W1-T15675-recon-name-the-cross-process-review-owner-lifecycle-defect-and-rule-whet.yaml`, blob `4317308d62d805e5ed0062d0594f57ba9c9c5662` (last changed in `00c306777951b2d747da312f902292e06e68d977`)
- pinned: W1-T15005 at `305e7d5112e80451d9f20294778aa8c19cb29ffc:plan/tasks.d/W1-T15005-the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.yaml`, blob `3dd3c21b8b7a9e97552e515f7361657d1d9b547f` (last changed in `b935a9dfe956d2da3d9b76d57c128f2ffce3cb3c`)
- pinned: W1-T17204 at `305e7d5112e80451d9f20294778aa8c19cb29ffc:plan/tasks.d/W1-T17204-retrieve-the-authoritative-records-for-the-review-owner-scope-ruling.yaml`, blob `a3b8be94356fa026f8ed91d83f384bca3b58ccef` (last changed in `76812b65a6a0aad92dea8f70260e1f610c0cc743`)
- pinned: proposal ids: none named by the report; nothing to pin (the retained report's "a proposal" carries no id).

## Authoritative files: lists

W1-T15111:

```text
src/lib/sweep.ts
src/run-task.ts
src/lib/review.ts
test/sweep/a-fix-child-sees-a-review-live-in-any-process-before-it-dispatches.test.ts
```

W1-T15675:

```text
docs/research/recon-review-owner-lifecycle.md
```

W1-T15005:

```text
src/lib/sweep.ts
src/lib/board.ts
test/console-api/board/the-console-shows-a-fix-waiting-on-a-review.test.ts
test/sweep/the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.test.ts
src/cli/commands/review.ts
src/lib/run-child.ts
src/lib/ledger.ts
```

W1-T17204:

```text
docs/research/recon-review-owner-lifecycle.md
```

## Difference against report section

Report list (provisional): `src/lib/review.ts`, `src/cli/commands/review.ts`,
`test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts`.

- Against W1-T15005 (the owner; seven files): the report list shares `src/cli/commands/review.ts`.
  `src/lib/review.ts` and the `test/review/a-dead-owner-proof...` test are NOT declared by
  W1-T15005. W1-T15005 declares six paths the report omits: `src/lib/sweep.ts`,
  `src/lib/board.ts`, `src/lib/run-child.ts`, `src/lib/ledger.ts`,
  `test/console-api/board/the-console-shows-a-fix-waiting-on-a-review.test.ts` and
  `test/sweep/the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.test.ts` (six paths).
- Against W1-T15111 (four files: `src/lib/sweep.ts`, `src/run-task.ts`, `src/lib/review.ts`,
  `test/sweep/a-fix-child-sees-a-review-live-in-any-process-before-it-dispatches.test.ts`):
  shares only `src/lib/review.ts`; `src/cli/commands/review.ts` and the `test/review/` test are
  not declared; `src/lib/sweep.ts`, `src/run-task.ts` and the sweep test are not in the report.
- Against W1-T15675 and W1-T17204 (each declares only
  `docs/research/recon-review-owner-lifecycle.md`): no path in common; both are recon/doc tasks
  and declare none of the report's source or test paths.
- Net: the provisional list is a proposed repair scope, not any task's declaration. Only
  `src/cli/commands/review.ts` is authorised by an existing declaration (W1-T15005).

## Unreadable verdicts

None: every named id was readable from the sibling checkout. No deny-floor refusal occurred.

## Proof anchors

Acceptance (a): docs/research/w1-t17204-authoritative-declarations.md contains a verbatim scope report quote section in docs/research/w1-t17204-authoritative-declarations.md
Acceptance (b): docs/research/w1-t17204-authoritative-declarations.md has a pinned or unreadable line for each named id in docs/research/w1-t17204-authoritative-declarations.md
Acceptance (c): docs/research/w1-t17204-authoritative-declarations.md has a difference against report section in docs/research/w1-t17204-authoritative-declarations.md
