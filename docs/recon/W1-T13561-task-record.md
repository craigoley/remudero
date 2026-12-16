# W1-T13561 task record

Authoritative record: `craigoley/remudero-ops` at commit `a555c972d2ddab5d658862aba39a81c90f331542`, path `plan/tasks.d/W1-T13561-flow-awaiting-ci-checks-pending-3m-60m-ceiling.yaml`.

The committed shard begins with `- id: W1-T13561` and resolves to Git blob
`27244520eadab77cc775a19fe227a2e9418a6534`. The ops catalog added the shard in
`8dc4769ca1a3403fe6f305aa306f6396fcd2b9f5` on 2026-11-18. The last change to
the shard at the pinned revision was `d7ab89505147e0f9bbc7c5bd10708144ee76115b`
on 2026-12-06.

Checked surfaces:

- **Core plan.** `plan/tasks.yaml` and `plan/tasks.d/` contained no exact
  `id: W1-T13561` at core `origin/main` revision
  `742ca52f93e194ad6a9c3668191255bb685b45a0`. The same search returned the
  `W1-T10000` shard as a positive control.
- **Core source, tests, and Git history.** The task ID appears in
  [`src/lib/sweep.ts`](../../src/lib/sweep.ts) and
  [`test/sweep/flow-awaiting-ci-checks-pending-3m-60m-ceiling.test.ts`](../../test/sweep/flow-awaiting-ci-checks-pending-3m-60m-ceiling.test.ts).
  Core commit `9cfc03b934687a7adc840111d76912f989c07f21` (PR #21804) contains
  those implementation and test changes. The task definition comes from the
  separate ops shard above.
- **Ops plan and task history.** The exact ID search covered `plan/tasks.yaml`
  and `plan/tasks.d/` at the ops catalog's locally stored `origin/main` and
  returned one matching record. The shard's Git path history established the
  addition and last change. GitHub rejected authentication for a live ops ref
  lookup, so the revision reported here is the verified local pin.
