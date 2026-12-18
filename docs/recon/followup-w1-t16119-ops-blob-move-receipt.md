# W1-T16119 acceptance proof and move receipt

Comparison result: the checkpoint's hash mismatch is confirmed and explained.
The filed `ops blob` proof expects the original public blob recorded by the
move receipt. The checkpoint reports the blob of the canonical ops record at
its cited revision, which includes the provenance line and subsequent edits.

## Filing and checkpoint

[Ops filing PR #3160](https://github.com/craigoley/remudero-ops/pull/3160)
merged at `6d2ebc9664d08c7490f225812885bb388e5106a2`. Its stored PR body
checks the shard's presence with `grep: id: W1-T16119`, which matches line 1
in the merge tree. The implementation proofs are in that shard,
`plan/tasks.d/W1-T16119-document-the-authoritative-record-and-move-provenance-for-w1-t12435.yaml`,
at blob `099c3912a28953590e75b6f8c59633ce40d6cbcc`. The same two proofs
are present at the inspected ops `origin/main`, where the shard's blob is
`5271d9732d5a1a639c0245a5abc2ad9dffac6be3`.

The public remote-tracking ref `origin/run-W1-T16119-1797434661217` points to
`cb9c80938d2e67fedf2c163822db0b5e3cd2676e`. I ran `grep -arn -- '<pattern>'`
against the exact `git show <revision>:<path>` bytes saved to a file for
[the checkpoint note](https://github.com/craigoley/remudero/blob/cb9c80938d2e67fedf2c163822db0b5e3cd2676e/docs/forensics/w1-t12435-authoritative-task-record.md)
at `docs/forensics/w1-t12435-authoritative-task-record.md`.

| Pattern | Checkpoint result |
| --- | --- |
| `ops blob: e18740cc710118dd843baba192c2d3eb38336a44` (filed) | Exit 1, zero matches |
| `verify: human` (filed) | Exit 0, line 15 |
| `ops blob: 8a20fd5ab54dc5c81cc5f7f47295356e739feec9` (positive control) | Exit 0, line 14 |

GitHub's PR search for `head:run-W1-T16119-1797434661217` returned no
results in either repository. The same public-repository search with
`head:plan-move-batch-1795537195724` returned PR #20708. The lookup establishes
the filed proofs and their results at the checkpoint. An implementation PR
body for the checkpoint remains unverified.

## Blob comparison and public receipt

Each revision below was read at the same path,
`plan/tasks.d/W1-T12435-scout-gardener-overseer-escalated.yaml`.

| Record | Revision | Git blob |
| --- | --- | --- |
| Public source named by `moved_from` | `8cc17d77cb818eeb1f850aee8bd43735ded5f643` | `e18740cc710118dd843baba192c2d3eb38336a44` |
| Initial ops import | `95d5bd7a5e1c276b807228c7d0add0fe823cfc3e` | `21b090d5078d76da8b8b3520714b46ef0ac1923d` |
| Canonical ops record at the checkpoint's cited revision | `03f0d4b9ab16f29cca72753be5028129455e1d81` | `8a20fd5ab54dc5c81cc5f7f47295356e739feec9` |
| Canonical ops record at the inspected ops `origin/main` | `cf9cbbafd25634dee8e5b57dc67e4ee9da34179f` | `8a20fd5ab54dc5c81cc5f7f47295356e739feec9` |

For each row, I hashed the raw `git show` bytes with Git's `blob <byte count>`
header and NUL terminator and checked the SHA-1 against
`git rev-parse <revision>:<path>`. I removed the single indented
`moved_from: remudero@8cc17d77cb818eeb1f850aee8bd43735ded5f643` line,
including its newline, and compared the remaining bytes to the public source
without reserializing the YAML. The stripped initial import equals the public
source byte for byte. The stripped canonical record hashes to
`b63f12d6e7975a44ba0d9ee02b5197e80e6be026` at both inspected ops revisions.
Among the later edits, `verify` changed from `auto` to `human` and `status`
changed from `queued` to `blocked`.

The stored [public move PR #20708](https://github.com/craigoley/remudero/pull/20708)
and its merge commit `86cdfd8ae6abf0312122083de9abe4a37b930262` agree on
the `Remudero-Moved-To` trailer for W1-T12435. It names the initial ops import
revision and path, with `blob=e18740cc710118dd843baba192c2d3eb38336a44`.
That hash also matches the blob in the merge commit's parent. `git diff-tree`
shows the deletion, and the path is absent from the inspected public
`origin/main` at `cd396e0c20f07c27ef8ad01876565eb3851c6a25`.
