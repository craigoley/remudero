# W1-T17298 task record lookup

The original task record for source run `W1-T17298-1797568433714` was found
in the authoritative `craigoley/remudero-ops` catalog. The source record
names W1-T15771, whose original filing was also recovered from that catalog.

## Stores checked

| Store | Outcome for W1-T17298 | Evidence |
| --- | --- | --- |
| All locally available refs in `craigoley/remudero` | Absent | In a non-shallow checkout with 11,090 refs, `git log --all --full-history -G` searched for the task ID in changes to `plan/tasks.d` and `plan/tasks.yaml`. A separate history search by shard filename found no match. The same history search form found W1-T9427 in the shards and W1-T220 in the legacy list. |
| Public `origin/main` | Absent | `git ls-tree` enumerated 5,350 shards and `git grep` checked exact ID lines in the shards and `plan/tasks.yaml`. The controls found W1-T9427 in a shard and W1-T220 in the legacy list. |
| Authoritative `craigoley/remudero-ops` catalog | Found | Authenticated GitHub API contents reads at ops commit `1c1c1a97ccaa8536c35cd1641c85bfd0c0ae9aa8` returned the W1-T17298 shard with its exact ID. The legacy `plan/tasks.yaml` contained `[]`. |
| Original filing revisions | Found | The GitHub API commit patch shows the ops shard being added. A contents read at that commit confirmed the original ID and blob. The same checks recovered W1-T15771's ops filing. Public first-parent history and pinned contents reads verified the five forensic records' filings. |

The public lookup used `05f68273b7126269591b6904faa53d2921473058` on
2026-12-20. HEAD, the local `origin/main`, and the advertised public
`refs/heads/main` agreed. HEAD was zero commits behind and zero ahead.
The lookup was limited to Git records and GitHub API metadata and contents.

## Recovered records

Both rows are from `craigoley/remudero-ops`. Catalog blobs are pinned to
commit `1c1c1a97ccaa8536c35cd1641c85bfd0c0ae9aa8`. For each shard, only the
`status` line differs between the filing and catalog contents.

| Task | Original filing commit | Original blob | Catalog blob |
| --- | --- | --- | --- |
| [W1-T17298](https://github.com/craigoley/remudero-ops/blob/2698f0c4e74d290f2c5a249280a04db7da04ede8/plan/tasks.d/W1-T17298-reconcile-w1-t15771-s-scope-with-the-original-fixture-ci-evidence.yaml) | `2698f0c4e74d290f2c5a249280a04db7da04ede8` | `c977290a0a3803233841b98c1dd717e0f11612e2` | `392badcdaed1cc079d6062a6ac1a528a9ee8e850` |
| [W1-T15771](https://github.com/craigoley/remudero-ops/blob/05621ada6331dbcf9e3f552e9c51ccd2481514a2/plan/tasks.d/W1-T15771-name-every-fixture-that-lets-the-14-day-stale-row-fire-on-the-wall-clock.yaml) | `05621ada6331dbcf9e3f552e9c51ccd2481514a2` | `4ecc2450875b4c6d18c18827eb1f3911e99dc94d` | `34e02cd22d17a1333dc6777af938d37633bdd9bb` |

## Forensic task rows

`git show 910207e3d23c882c3a55fc2209941d17c1c947ed:docs/forensics/fix-lane-abandoned-14d.md`
read blob `28ee69ad5ce01c6d9e6cfdf8053e6b0da0317b8b` and yielded five distinct
task IDs. All five were recovered from public `craigoley/remudero` history.
The filing commits are the first introductions on public `main`. Each
record had the same blob at the forensic commit and at the inspected public
`origin/main` commit `05f68273b7126269591b6904faa53d2921473058`. W1-T220's
blob covers the whole legacy list.

| Task | Plan path | Filing commit | Filing blob | Blob at forensic commit and inspected `origin/main` |
| --- | --- | --- | --- | --- |
| W1-T220 | `plan/tasks.yaml` | `d125e3a6cb588156e3afcb7ceaeda626b9fd7efa` | `57de601f24d476c1bc30969b621d41ed15e66b72` | `4f7b11c7c694a482e077db0e692abc5874cf6611` |
| W1-T4739 | `plan/tasks.d/W1-T4739-fixed-clock-fixtures-main-health.yaml` | `ba590e31d067ad4edfa19a40a0e25707ffb4ace2` | `d24380cf4879869a6ac1b76c6b4af8663dc63f95` | `e5e997a94dbaa1aee460fbf26d2ee3a34f61b8a1` |
| W1-T5826 | `plan/tasks.d/W1-T5826-a-fixture-crossing-on-main-warns-ahead-instead-of-reddening-ci.yaml` | `fad337c13146d87b3e03a680d7cc0e554391092a` | `a338b6dff90bea70e33f0e012b15a3a165a2b5a7` | `099d02b538e2412e3262bef973abc2707eafeac3` |
| W1-T7812 | `plan/tasks.d/W1-T7812-the-expiring-fixture-census-blocks-a-near-crossing-only-once-proven-red.yaml` | `60542bad0e3f2c99b0926ca56bb692694706212d` | `143614b348d41f0eb0dc6b1e3d58d6cd27d10aeb` | `444473c8bc5d8f2bca5e4164af950e9187ad134c` |
| W1-T12701 | `plan/tasks.d/W1-T12701-rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.yaml` | `0558d8fb71102f2662e09217179a4f2de0d21799` | `50a47620896047342bec47818dee775b5d87ec60` | `dff1b595daad6f1c33c4ce1e472d6a41ab0d939c` |
