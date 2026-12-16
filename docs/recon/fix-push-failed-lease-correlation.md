# Historical fix.push_failed correlation with the retained-commit lease defect

The original five failures remain unresolved; the retained-commit lease mechanism is established.
The available evidence contains 91
failures and does not identify which five the original scout selected. A stale
lease rejection alone cannot establish that the lease named an unpublished commit.

## Sources and population

- [PR #21738](https://github.com/craigoley/remudero/pull/21738): GitHub reports
  `merged: true`, merged at `2026-12-05T06:11:15Z`, merge commit
  `385a0b4eb6a85c50121b6238aa09e377f8f7f1d8`. Its body says five rows occurred
  across a trailing window, but supplies neither window boundaries nor row identities.
- The PR's complete two-file patch changes `roundPushBaseSha` and adds
  `test/gardeners/scout-fix-push-failed.test.ts`. Its public discussion contains
  a fix-round receipt and proof results, but no mapping to the original five rows.
- Local source: `.rmd-evidence/W1-T16163.ledger.ndjson`, parsed as JSON, one
  record per physical line. SHA-256:
  `6b8ebdeafa67ab56779afec013516b3191ecbb85779c7f02a01448868d6774d9`.
  The companion `.summary.json` reports a window beginning
  `2026-11-01T13:10:27.606Z` inclusive and ending
  `2026-12-16T13:10:27.606Z` exclusive; one live source, zero plain archives,
  502 gzip archives, and no unread archives. These archive coverage claims are
  supplied provenance, not an independent re-read of the host ledger.
- Positive control: all 91 parsed records have `step: fix.push_failed`; their
  maximum timestamp equals the summary's `2026-12-16T00:24:13.347Z`.
  The extract does not cover the final 12 hours 46 minutes of the requested
  window with a selected event; it cannot establish absence after its newest row.

| Observed error family | Records | Lease-defect attribution |
| --- | ---: | --- |
| Git rejection containing `stale info` | 81 | Unresolved without the actual remote and retained local heads |
| DNS resolution failure | 1 | Refuted as the immediate cause: GitHub was unreachable |
| Missing worktree `.git` refusal | 3 | Refuted as the immediate cause: no host git call ran |
| Live review holds the head | 5 | Refuted as the immediate cause: the writer refused before pushing |
| Git configuration read terminated by SIGTERM | 1 | Refuted as the immediate cause: the prerequisite read was terminated |

These disjoint families sum to 91. They measure the supplied extract, not the
original five-event cohort. The extract has only failure events, so it cannot
establish a failure rate, a deployment boundary, or recovery after the merge.

## What the merged fix establishes

DISPOSITION: confirmed — the retained-commit lease mechanism, demonstrated by the merged patch and its real-git regression fixture; no historical row is confirmed by that fixture.

Before #21738, selecting the observed published head as `roundPushBaseSha`
required both `priorReproduction` and `publishedHead === priorHeadSha`.
Without a reproduction record, an unpublished retained descendant could become
the expected remote head through `roundBase.baseSha`. Git then rejected a lease
expecting that unpublished commit even though the remote still held the snapshot.
The patch removes the `priorReproduction` condition: observing that the remote
still equals the snapshot is sufficient to lease the snapshot.

In this checkout, `runFixRung` reads the local starting head, derives `roundBase`
through `fixRoundBaseHead`, and obtains `publishedHead` from
`deps.readRemoteBranchHead ?? lsRemoteBranchHead`. It chooses `roundPushBaseSha`
at `src/cli/commands/fix.ts:5986`, then passes it as the push's prior head at
`src/cli/commands/fix.ts:7548`. The production `pushFixRound` implementation
embeds that argument in `--force-with-lease` at `src/run-task.ts:10945`.
The failure producer at
`src/cli/commands/fix.ts:3714` logs the caught error plus `head_sha` and
`pr_head_sha`; it does not log the round's retained starting head or actual remote
head at rejection. The command embedded in `error` can expose the lease argument,
but does not supply the missing relationship between those heads.

The existing test `W1-T13122: fix.push_failed no longer recurs` creates an actual
bare origin, retains an unpublished local repair, completes it in another round,
and checks that the lease uses the published head and the repaired descendant
reaches origin. Its companion, `W1-T13122: the symptom is still recorded when its
failure occurs`, forces a receive-size rejection and checks that the failure
remains recorded and CI is not awaited. These prove the bounded mechanism and
symptom preservation, not the provenance of the five historical events.

## Original five historical rows

The original selection source is unavailable. The following are five explicit
unresolved source slots, not invented events or the first five lines of the wider
extract. `unavailable` means the historical value cannot be recovered from the
accessible selection evidence. Once the original selection is recovered, each
slot needs an exact timestamp/run/head join before its disposition can change.

ROW 1: source raw_error lease_match — source=original scout row mapping unavailable; timestamp=unavailable; run/task=unavailable; PR/head=unavailable; raw_error=unavailable; lease_match=unresolved; reason=the five-row claim supplies no identifier for historical row 1.
ROW 2: source raw_error lease_match — source=original scout row mapping unavailable; timestamp=unavailable; run/task=unavailable; PR/head=unavailable; raw_error=unavailable; lease_match=unresolved; reason=the five-row claim supplies no identifier for historical row 2.
ROW 3: source raw_error lease_match — source=original scout row mapping unavailable; timestamp=unavailable; run/task=unavailable; PR/head=unavailable; raw_error=unavailable; lease_match=unresolved; reason=the five-row claim supplies no identifier for historical row 3.
ROW 4: source raw_error lease_match — source=original scout row mapping unavailable; timestamp=unavailable; run/task=unavailable; PR/head=unavailable; raw_error=unavailable; lease_match=unresolved; reason=the five-row claim supplies no identifier for historical row 4.
ROW 5: source raw_error lease_match — source=original scout row mapping unavailable; timestamp=unavailable; run/task=unavailable; PR/head=unavailable; raw_error=unavailable; lease_match=unresolved; reason=the five-row claim supplies no identifier for historical row 5.

DISPOSITION: unresolved — all five original row mappings and their causal correlations; the available 91-event extract cannot identify the original cohort merely by its count or order.

## Independently identified examples from the wider extract

These examples anchor each observed error family. They are not claimed to be
members of the original five. Each `raw_error` below is the complete ledger
`error` serialized as a JSON string, preserving embedded newlines as `\n`.
Line numbers refer to the hash-identified extract above; an absent `pr_number`
is reported as unavailable rather than inferred from a task or branch.

EXTRACT 1: source=.rmd-evidence/W1-T16163.ledger.ndjson:1; timestamp=2026-11-03T13:43:04.061Z; run=DAEMON-1793705520357; task=W1-T10354; PR=unavailable; head=a2792338ece57ed8c6a518205c60ca0b75d94c3e; pr_head=ac781a8bf6702103561a7d418617929673d18b57; raw_error="Command failed: git -C /home/node/Remudero/worktrees/sweep-W1-T10354-1793710582664 push --force-with-lease=refs/heads/run-W1-T10354-1793652919426:ac781a8bf6702103561a7d418617929673d18b57 origin a2792338ece57ed8c6a518205c60ca0b75d94c3e:refs/heads/run-W1-T10354-1793652919426\nTo https://github.com/craigoley/remudero.git\n ! [rejected]            a2792338ece57ed8c6a518205c60ca0b75d94c3e -> run-W1-T10354-1793652919426 (stale info)\nerror: failed to push some refs to 'https://github.com/craigoley/remudero.git'\n\nTo https://github.com/craigoley/remudero.git\n ! [rejected]            a2792338ece57ed8c6a518205c60ca0b75d94c3e -> run-W1-T10354-1793652919426 (stale info)\nerror: failed to push some refs to 'https://github.com/craigoley/remudero.git'"; lease_match=unresolved; reason=stale rejection does not identify the retained local base or the actual remote head.

EXTRACT 3: source=.rmd-evidence/W1-T16163.ledger.ndjson:3; timestamp=2026-11-11T18:07:11.686Z; run=work-fix-dispatch-W1-T11170-1794418817552-9801; task=W1-T11170; PR=unavailable; head=3c4ff85a77310e3ce4fcf919cc992386a5ff6c37; pr_head=7191908fe38409d2b69d1afe0a76cb0fbf3a7588; raw_error="worktree-git: refusing a host git call into /home/node/Remudero/worktrees/sweep-W1-T11170-1794419855072: the worktree has no .git entry (recorded gitdir <none>, .git entry <absent>) — nothing was run (W1-T6106)"; lease_match=refuted; reason=the host refused the missing worktree before running git.

EXTRACT 42: source=.rmd-evidence/W1-T16163.ledger.ndjson:42; timestamp=2026-11-29T05:23:28.632Z; run=work-fix-dispatch-W1-T15199-1795925743396-b18f; task=W1-T15199; PR=21261; head=45b0552d82b017539665b4d5c1b21016e1c3a00f; pr_head=f743cb9aa552d85f2d8e131ef20cca72525488ce; raw_error="Command failed: git -C /home/node/Remudero/worktrees/sweep-W1-T15199-1795925823328 push --force-with-lease=refs/heads/run-W1-T15199-1795915092485:f743cb9aa552d85f2d8e131ef20cca72525488ce origin 45b0552d82b017539665b4d5c1b21016e1c3a00f:refs/heads/run-W1-T15199-1795915092485\nfatal: unable to access 'https://github.com/craigoley/remudero.git/': Could not resolve host: github.com\n\nfatal: unable to access 'https://github.com/craigoley/remudero.git/': Could not resolve host: github.com"; lease_match=refuted; reason=DNS resolution prevented contacting GitHub.

EXTRACT 43: source=.rmd-evidence/W1-T16163.ledger.ndjson:43; timestamp=2026-11-29T06:17:12.679Z; run=work-fix-dispatch-W1-T15005-1795923576015-1b38; task=W1-T15005; PR=21047; head=a94447eafe3ba0f567a487c3096ef21a28ec788f; pr_head=1f77c275ad0f3581e7087e080ace465a4c483d9e; raw_error="Command failed: git config --list --show-scope --null --no-includes\nstopped by SIGTERM at its 30000ms loop-available budget"; lease_match=refuted; reason=a git configuration read was terminated before a push could be established.

EXTRACT 72: source=.rmd-evidence/W1-T16163.ledger.ndjson:72; timestamp=2026-12-04T06:09:50.812Z; run=work-fix-dispatch-W1-T15275-1796361004699-74ab; task=W1-T15275; PR=21664; head=fc19a5349e180e3ab1c8d2e19bdea41871204b93; pr_head=6cf5c8b51cf47b9873d0ef5ff0ab0cebe197f81d; raw_error="refusing to push refs/heads/run-W1-T15275-1796351063716: a live review (pid 1115902, run review-PR21664-39141d5f-bb71-42f1-8765-ff6583aee8dc) holds head 6cf5c8b51cf47b9873d0ef5ff0ab0cebe197f81d of https://github.com/craigoley/remudero/pull/21664; the write waits for its verdict; nothing was pushed"; lease_match=refuted; reason=the live-review guard refused the write before any push.

DISPOSITION: refuted — the immediate causes in extract lines 3, 42, 43 and 72 differ from the retained-commit lease defect; membership in the original five remains unknown.

## Bounded recommendations

OTHER-CAUSES: follow-up — keep the following investigations separate from the retained-commit lease fix; each has a concrete evidence boundary and stop condition.

- Recover the original scout selection window and five event identities from its
  retained host receipt. Join those five only to round-start/local-head, remote-head,
  push-command and reproduction evidence. Confirm the defect only when the old
  lease expects a retained unpublished commit while the remote remains at the
  snapshot and the prior-reproduction condition was absent. Refute it when a
  different immediate failure is evidenced; otherwise retain unresolved.
- For the three missing-worktree refusals, inspect ownership and retirement events
  for those exact runs and worktree paths. Stop when their removal sequence is
  accounted for; do not weaken the `.git` guard.
- For the five live-review holds, join the named review run/PID and held SHA to
  its verdict and subsequent write attempt. Distinguish an active review from an
  abandoned claim before proposing any repair; do not bypass the review hold.
- For the single DNS failure (extract line 42), inspect resolver/network evidence
  for that run and time. For the SIGTERM (line 43), inspect the subprocess budget
  and cancellation evidence for the named configuration read. These are separate
  failures; stop at a per-run explanation before proposing retry or budget changes.
- For stale-lease failures, inspect exact branch/head transitions, including
  concurrent base refreshes, before attributing them to retained commits. The
  later failures in this extract do not establish whether the fixed code was
  running. Preserve all symptom rows and enforcement while collecting evidence.

## Validation

At checkout head `ef0ae4ad5543059aaa6926ca431ef22949ef81b4`, the existing
`test/gardeners/scout-fix-push-failed.test.ts` ran successfully: 2 tests,
0 failures. The docs census and its two other text readers also passed:
`test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts`,
`test/docs-index.test.ts`, and
`test/worker/a-harness-commit-that-changes-a-doc-carries-a-fresh-docs-index.test.ts`
(40 tests, 0 failures). These checks validate the mechanism and documentation
integration; they do not recover the original five identities. The supplied
ledger and summary remain host evidence and are not included as repository files.
