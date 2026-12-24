authoritative-record-verdict: FOUND in public checkout `origin/main` history as commit `cd60f2a628a6326cb1d9eda3b580d8a7dce1b947` (PR #22696); the task shard was not found in the searched public plan surfaces.

# W1-T16749 authoritative record search

## Proposal head and ancestry

The proposal head named by the W1-T17493 audit contract, `f80a34383bc35adb4921fb8d85d85929ff0bbfd1`, is a W1-T16198 commit (#22688), not a W1-T16749 proposal. The actual W1-T16749 implementation commit is `cd60f2a628a6326cb1d9eda3b580d8a7dce1b947` (#22696). Both commits are ancestors of `origin/main` and this checkout's `HEAD`.

| Commit checked with `git merge-base --is-ancestor` | Against `origin/main` | Against checkout `HEAD` |
| --- | --- | --- |
| Contract proposal head `f80a34383bc35adb4921fb8d85d85929ff0bbfd1` (W1-T16198) | exit 0 (ancestor) | exit 0 (ancestor) |
| W1-T16749 implementation `cd60f2a628a6326cb1d9eda3b580d8a7dce1b947` | exit 0 (ancestor) | exit 0 (ancestor) |

## Public plan search

Searches below were run against this checkout and `origin/main` for both `W1-T16749` and `16749`, in tracked paths and contents where applicable.

| Search surface | Finding |
| --- | --- |
| `plan/tasks.yaml` | No task ID or numeric match in checkout or `origin/main`. |
| `plan/tasks.d/` | No task ID or numeric match in tracked filenames or contents in checkout or `origin/main`. |
| `plan/merged.d/` | Directory absent in checkout and `origin/main`; no search surface exists there. |
| `MASTER-PLAN.md` | No task ID or numeric match in checkout or `origin/main`. |
| `LEARNINGS.md` | No task ID or numeric match in checkout or `origin/main`. |
| `DECISIONS.md` | No task ID or numeric match in checkout or `origin/main`. |

The task record is therefore not present on the searched public plan surfaces. The code and test are present in public history and on both inspected trees. The checkout does not expose the private ops catalog or external task ledger, so those surfaces remain unsearched; this audit cannot establish whether an external copy of the task record exists.

## Code and test in this checkout

Commit `cd60f2a628a6326cb1d9eda3b580d8a7dce1b947` is titled “feat: a fix round that renames a function-local name is not refused as a census rename” and carries the commit trailer `Remudero-Task: W1-T16749`. It changes `src/lib/fix-round-rename-dodge.ts` and adds the test below. The same commit is reachable from `origin/main` and `HEAD`.

The test file `test/fix-lane/an-import-only-reader-does-not-refuse-a-function-local-rename.test.ts` carries these three criteria:

| Criterion | Test title |
| --- | --- |
| 1 | `W1-T16749 criterion 1: import-only readers allow a local rename, including core PR 22093's source to part shape` |
| 2 | `W1-T16749 criterion 2: a text path or covering source-subject marker still refuses and names the reader line` |
| 3 | `W1-T16749 criterion 3: top-level, exported and unreadable bindings retain the original refusal` |

Those tests exercise `src/lib/fix-round-rename-dodge.ts`, imported in the test as `#src/lib/fix-round-rename-dodge.js`.

## Operator follow-up

Any plan-shard filing that re-homes the task record from its authoritative source waits for operator approval. This audit did not copy or create a plan record.
