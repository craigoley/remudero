# W1-T15352 task record location

Verdict: located

The record is in the private `craigoley/remudero-ops` catalog at
`plan/tasks.d/W1-T15352-document-the-dispatch-expedite-lane-and-its-deploy-fast-path-separately.yaml`.
Catalog `origin/main` was at `8767770f7ee29c5a10fd39acc973cfa641c6369c` on 2026-12-17.
The [pinned catalog record](https://github.com/craigoley/remudero-ops/blob/8767770f7ee29c5a10fd39acc973cfa641c6369c/plan/tasks.d/W1-T15352-document-the-dispatch-expedite-lane-and-its-deploy-fast-path-separately.yaml)
and the GitHub Contents response for catalog `main` identify blob
`b1b957588ba52fdaefdf6ff05e059e3b471b1435`.

## Search results

Commands ran in the public checkout except where marked as catalog commands. The public
`origin/main` snapshot was `1c1078bce9f3d0960b087892473eafd0717cc73a`.

| Location | Exact command | Result |
| --- | --- | --- |
| Public plan at `origin/main` | `git grep -n -F 'W1-T15352' origin/main -- plan/tasks.yaml plan/tasks.d` | **Absent.** Exit 1. Substituting the control ID `W1-T10000` found its task shard. The same target search at the advertised live main tip `0d6775c5990ef57d25ed5db192f556dd66a6df85` exited 1. |
| Public plan history | `git log --all -S'W1-T15352' --format='%h %cI %s' -- plan` | **Absent from the pickaxe results.** Exit 0 with no output. The control `git log --all -S'W1-T10000' -1 --format='%h %cI %s' -- plan` returned `1ee8b2fdae`. |
| Live public reservation and worker branches | `git ls-remote origin 'refs/rmd-id/W1-T15352' 'refs/heads/run-W1-T15352-*' 'refs/heads/main'` | **Reservation ref found.** It points to `eb2849a5cb55d48edfdaaadaf38ab6c51c3d3269`. **Live worker branches absent.** The query succeeded and returned the control `refs/heads/main` alongside the reservation. |
| Public reservation commit | `git ls-tree eb2849a5cb55d48edfdaaadaf38ab6c51c3d3269` | **Record absent.** The reservation commit resolved and its tree was empty. |
| Cached public worker branch | `git for-each-ref --format='%(objectname) %(refname)' refs/rmd-id/W1-T15352 refs/rmd-dispatch/W1-T15352 refs/remotes/origin/run-W1-T15352-1797318934172 refs/remotes/origin/main` | **Cached worker ref found** at `401dc3145caf97f064e01ee4ccb1d8df7c47a85f`. Cached `origin/main` also resolved. Neither custom ref had a local match. |
| Public PR head | `git ls-remote origin 'refs/pull/22298/head' 'refs/heads/main'` | **Found.** GitHub advertises the same worker commit as the head of [PR #22298](https://github.com/craigoley/remudero/pull/22298). |
| Public worker commit | `git grep -l -F 'W1-T15352' 401dc3145caf97f064e01ee4ccb1d8df7c47a85f -- plan/tasks.yaml plan/tasks.d` | **Record absent.** Exit 1. |
| Public source commit cited by the follow-up | `git grep -l -F 'W1-T15352' 3c2e9e61a1563dafd47fc81c61312ac93479d49e -- plan/tasks.yaml plan/tasks.d` | **Record absent.** The commit resolved and the search exited 1. |
| Catalog `origin/main` | `git ls-tree origin/main -- plan/tasks.d/W1-T15352-document-the-dispatch-expedite-lane-and-its-deploy-fast-path-separately.yaml` (catalog) | **Found.** Returns blob `b1b957588ba52fdaefdf6ff05e059e3b471b1435`. The cached catalog also carries it at `81ceed486828695e42d8c1022a0fe23f854780c7`, checked with the same command using that commit in place of `origin/main`. |
| Catalog live Git refs | `git ls-remote https://github.com/craigoley/remudero-ops.git 'refs/heads/main' 'refs/heads/run-W1-T15352-*' 'refs/rmd-id/W1-T15352'` | **Unreadable via Git.** Authentication failed. The GitHub Contents check above read catalog `main` successfully. |

The public HEAD hits in
`test/review/a-build-waiting-longer-than-a-green-heads-review-outranks-it-for-the-next-free-worker.test.ts`
use W1-T15352 as a fixture ID. The public implementation is
[`0cdecee54c38893ff2f7bc6d66efbce4e51ec3c9`](https://github.com/craigoley/remudero/commit/0cdecee54c38893ff2f7bc6d66efbce4e51ec3c9).
`git show --format='%H%n%B' --stat 0cdecee54c38893ff2f7bc6d66efbce4e51ec3c9` shows the
W1-T15352 trailer and an edit to `docs/operator-guide.md`.

### Sweep of locally visible ref tips

Run this in each repository with `path` set to the verified catalog path above, then to its
`tasks.d/` form and to the control `README.md`.

```sh
git for-each-ref --format="%(refname):$path" |
  git cat-file --batch-check='%(objectname) %(objecttype)'
```

| Repository | Ref tips checked | Exact catalog path | `tasks.d/` form | Control `README.md` |
| --- | ---: | --- | --- | ---: |
| Public checkout | 10,601 | Absent at every checked tip | Absent at every checked tip | 9,244 hits |
| Private catalog checkout | 1,694 | Found at 1,073 tips across two distinct blobs | Absent at every checked tip | 1,693 hits |

## Supplied path

The path supplied verbatim in the W1-T17183 brief is
`tasks.d/W1-T17183-locate-the-w1-t15352-task-record-across-every-ref-it-could-live-at-and-r.yaml`.
The following command returned no entry in the public checkout. In the catalog it returned only
the `plan/tasks.d/` entry, which is the W1-T17183 follow-up record.

```sh
git ls-tree origin/main -- tasks.d/W1-T17183-locate-the-w1-t15352-task-record-across-every-ref-it-could-live-at-and-r.yaml plan/tasks.d/W1-T17183-locate-the-w1-t15352-task-record-across-every-ref-it-could-live-at-and-r.yaml
```

The original W1-T15352 pathname is unreadable from the ratified follow-up. The follow-up
refers to a supplied path without spelling it out. At its cited public source commit,
`src/lib/ops-catalog-source.ts` builds shard labels as `tasks.d/${e.path}`, and
`src/lib/plan.ts` stores the label as `sourcePath`. For this shard that yields
`tasks.d/W1-T15352-document-the-dispatch-expedite-lane-and-its-deploy-fast-path-separately.yaml`,
the catalog label tested in the ref sweep. Its use as the original follow-up's literal path
remains unconfirmed.

## Acceptance criteria from the located record

```yaml
  acceptance:
    - claim: "the operator guide documents the dispatch.expedited audit row"
      proof: "grep: dispatch.expedited in docs/operator-guide.md"
    - claim: "the operator guide states the share rule as lanes - 1 with a one-lane floor for the ordinary queue"
      proof: "grep: lanes - 1 in docs/operator-guide.md"
    - claim: "the operator guide states the ordinary queue always keeps a lane under the expedite share"
      proof: "grep: the ordinary queue always keeps a lane in docs/operator-guide.md"
    - claim: "the operator guide names W1-T14360 as the deploy freshness fast path, separate from dispatch"
      proof: "grep: W1-T14360 in docs/operator-guide.md"
    - claim: "the operator guide states there is no numeric expedite weight"
      proof: "grep: no numeric expedite weight in docs/operator-guide.md"
```
