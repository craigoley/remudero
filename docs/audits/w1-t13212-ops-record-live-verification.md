# W1-T13212 ops record: live verification before restoration

record-verdict: FOUND

Verified on 2026-12-27 UTC through the authenticated GitHub connection to
`craigoley/remudero-ops`. Reading `refs/heads/main` returned commit
`578f669a85ac99cbe4174df9d6c5e2eb16314b4a`; reading the record at that exact
commit returned blob `4d445445026c6ee390e8151fb6abb2a937d4eb5a`.
This pins live ops main, rather than relying on a local `origin/main` ref.

- Ref read: [ops main](https://api.github.com/repos/craigoley/remudero-ops/git/ref/heads/main).
- Record path: `plan/tasks.d/W1-T13212-the-read-broker-refuses-a-socket-path-too-long-to-bind.yaml`.
- Pinned content: [record at the observed commit](https://github.com/craigoley/remudero-ops/blob/578f669a85ac99cbe4174df9d6c5e2eb16314b4a/plan/tasks.d/W1-T13212-the-read-broker-refuses-a-socket-path-too-long-to-bind.yaml).

The blob is identical to the historical ops snapshot cited in
[the record and evaluated-base audit](w1-t13212-record-and-evaluated-base.md).
That audit's authentication failure described its earlier lookup; this check
successfully read the live ref and then the immutable record. The observation
establishes the record at the pinned commit, not changes after that read.

## Filed proof compared with the refused proof

The live filed criterion 2 proof matches the refused criterion 2 proof verbatim:

```text
grep: W1-T13212 criterion 2 in test/github/daemon-github-reads-share-one-in-process-client.test.ts
```

This is the second acceptance proof in the pinned ops record and the exact
`proof` field of the refusal row below. The `anchor.built` row at
`2026-11-19T02:49:02.215Z` (extract line 84) independently contains that proof.
Equality of the proof text does not imply equality of the matching test content.

## Flagged run refusal

The supplied extract's `pr.open_refused` row at `2026-11-19T03:16:07.454Z`
(line 365 of `.rmd-evidence/W1-T18579.ledger.ndjson`) names run
`W1-T13212-1795056386606`, head
`867deb00e829065fa2b54d48d6cc48bb026462e6`, the proof above, and proof status
`5`. Its executor reported exit `0`, one hit and `verdict: pass`, followed by:

```text
36:  // W1-T13212 criterion 2: include mkdtemp's suffix and the full socket path when choosing a root.
discrimination: executed_stale — every matching line is a comment
```

Reading the test from that head with `git show` confirms the recorded comment.
The row supplies no evaluated merge-base SHA or successful base comparison.
Its comment-only discrimination does not establish that the proof passed at the
merge base; see [the refusal finding](merge-base-proof-pass-finding.md) and the
later evaluated-base reconstruction linked above.

All 376 supplied JSON rows parsed. The summary receipt covers
`2026-10-28T08:53:49.127Z` inclusive to `2026-12-27T08:53:49.127Z` exclusive,
with 1 live file, 0 plain archives and 516 gzip archives read, and no unread
archives. Selected rows span `2026-11-19T02:46:26.627Z` through
`2026-11-19T08:19:13.829Z`. The readable refusal and anchor are positive
controls for the proof comparison. This extract establishes the historical
refusal, not later run outcomes; it is separate from the live ops read.

## Current test content

At core HEAD `d551d6d67a46774accb38898b0acb1660d062b52` and locally stored
`origin/main` `89d834993b5e0e0002a60806a3b8a5462fd26293` (HEAD is two commits
behind), the same pattern instead matches an executable test declaration at
line 187:

```text
W1-T13212 criterion 2: under a long temp root the suite's broker directory still holds a socket path that binds
```

The test calls the suite's `scene` helper under a deliberately long `TMPDIR`,
checks the resulting socket path's byte length, and binds a real Unix socket.
The current match therefore differs from the refused head's comment-only hit.
The lookup uses the filed executor form:

```sh
grep -arn -- 'W1-T13212 criterion 2' test/github/daemon-github-reads-share-one-in-process-client.test.ts
```

The verification document was absent from the locally stored core
`origin/main` before this change, so its three documentation proofs had no
target there. The test already exists; this audit records the live record and
historical refusal without changing that test or the ops record.
