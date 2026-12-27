# W1-T13212 task record and the merge base for run 1795056386606

The ops catalog holds the filed record, and the main reflog identifies the opener's merge base.
The criterion 2 proof returned early because its only hit on the refused head
was a comment.

The [2026-12-27 live verification](w1-t13212-ops-record-live-verification.md)
subsequently read ops main through the authenticated connection and confirmed
the same record blob and criterion 2 proof. The snapshot and authentication
failure below describe this earlier investigation.

## Task record

record-verdict: FOUND

The record is in `craigoley/remudero-ops` at
`plan/tasks.d/W1-T13212-the-read-broker-refuses-a-socket-path-too-long-to-bind.yaml`.
The blob is `4d445445026c6ee390e8151fb6abb2a937d4eb5a` at the ops checkout's
`origin/main` commit `c6571db18313d380cb0b05b39441bdf0b9e2e730`. The ops remote
rejected authentication, so that snapshot is pinned to the local remote-tracking ref.

Following the [W1-T16099 lookup](w1-t16099-record-lookup.md), a fixed-string
search for `W1-T13212` in `plan/tasks.yaml` and `plan/tasks.d` on core's
`origin/main` at `6bb8be0f2e48c20f6cd4b340270102b8157ba746` found one reference
in the W1-T13215 record. The W1-T13212 path itself is absent. The same search in
ops returned 27 lines, including the record. The `W1-T3887` control returned
seven lines in core and two in ops.

Core path history recovers blob `e384f91b080c27b5cb19ade5db87d9e58590373b`
from the run's starting commit `fd59afb38b99d981e98194140f9907d5a5d50a22`.
Core removed the file in `1643424ef845cbf66b0c63916e6f00b984c8c288` (#21596).
The move trailer identifies the final core blob
`d0781e42261d45669caa07382e4c644be08132c9` and points to ops commit
`25f9997ac6eba90b651a57b960919055c3ec71a3`, which contains the record at
blob `3e413958cd1bf21738ba2c7b9ac34e59a6c42925`.

The filed acceptance block below is identical in the run-era core blob and
the ops snapshot. Criterion 2's proof still matches the proof in the
`anchor.built` and `pr.open_refused` rows for the flagged run.

```yaml
  acceptance:
    - claim: "A broker asked to serve a directory whose socket path is longer than the platform's socket-path capacity refuses before it binds, with a message that names the path, its length in bytes and the limit"
      proof: "grep: W1-T13212 criterion 1 in test/github/every-mac-session-reads-github-through-one-broker.test.ts"
    - claim: "The in-process client suite builds its broker directory through the shared short-path rule, so its live-broker test binds on a host whose temp root is long"
      proof: "grep: W1-T13212 criterion 2 in test/github/daemon-github-reads-share-one-in-process-client.test.ts"
    - claim: "invariant:a-refused-broker-changes-nothing — the refusal comes before the broker removes a socket file or writes a heartbeat, so a live broker's socket in that directory survives it, and a path that fits is served exactly as on origin/main"
      proof: "grep: W1-T13212 criterion 3 in test/github/every-mac-session-reads-github-through-one-broker.test.ts"
```

## Base resolved at PR open

evaluated-base: fd59afb38b99d981e98194140f9907d5a5d50a22

**Recorded.** The ledger extract and coverage summary account for six selected
rows from `2026-10-19T21:39:15.651Z` inclusive to `2026-12-18T21:39:15.651Z`
exclusive. The extraction read one live file, zero plain archives and 416 gzip
archives, with zero unread archives. Five rows belong to
`W1-T13212-1795056386606`, and a later anchor mentions the run. On November 19
the `worktree.add` row at `02:47:51.776Z` recorded the starting base. The
`pr.open_refused` row at `03:16:07.454Z` recorded the head
`867deb00e829065fa2b54d48d6cc48bb026462e6`, criterion 2, and status 5. The
refusal carries no merge-base SHA.

**Reconstructed.** At the refused head, `ghPrCreateFillCommandAsync`
(`src/cli/commands/run-task-verb.ts:1875`) passes `origin/main` to
`openPullRequestCheckedAsync`. The pre-run and final check both call
`mergeBaseFor` (`src/lib/pr-open.ts:504–519`), which runs
`git merge-base origin/main HEAD`. The pre-run supplies that SHA to the
criterion 2 proof, and the final check retrieves the result keyed by proof
and base SHA (`src/lib/pr-open.ts:710–739`).

The core checkout's `origin/main` reflog records a fast-forward to
`610b8f15ac737e1ebc099306d7d0068ed8686561` at `03:13:23Z`. The next update was
at `03:22:27Z`, after the refusal. The same `610b8f15…` commit is the latest
first-parent commit on main before the refusal by committer time. The historic
ref lookup and merge-base computation give:

```text
$ git rev-parse 'origin/main@{2026-11-19T03:16:07Z}'
610b8f15ac737e1ebc099306d7d0068ed8686561
$ git merge-base 610b8f15ac737e1ebc099306d7d0068ed8686561 867deb00e829065fa2b54d48d6cc48bb026462e6
fd59afb38b99d981e98194140f9907d5a5d50a22
```

The result is also the refused head's sole parent. The reflog and opener
code establish which base the opener supplied. As explained below, the proof
exited before reading that base.

## Test blob and the refusal

starting-base-blob: 98beb15e007a417d9e817210b0bd8ed206134583

That is the blob of `test/github/daemon-github-reads-share-one-in-process-client.test.ts`
at the starting commit. At the refused head, the blob is
`5ab7eb8b70fdb664dd960c0593680d3d25837476`. The diff changes the `scene`
fixture from choosing `/tmp` on macOS to calling `shortPathWhenTooLong` with
a byte-length check that includes the generated directory suffix and full
broker socket path. The new comment above that call is the sole criterion 2
hit and matches the recorded line verbatim.

```text
36:  // W1-T13212 criterion 2: include mkdtemp's suffix and the full socket path when choosing a root.
```

Running each filed pattern with `grep -arn --` on its file from each commit
gave zero hits (exit 1) for all three patterns at the starting base. The
`^import assert` control matched in both base files. At the refused head,
criteria 1 and 3 each hit a test declaration. Criterion 2 returned exit 0
on the comment alone. The historical `check-proof` code
(`src/lib/check-proof.ts:900–927` at the refused head) returned
`executed_stale` before printing the base ref or opening the base tree.
This explains the status 5 reported in the
[earlier finding](merge-base-proof-pass-finding.md) and the absence of a
base comparison in the refusal output.
