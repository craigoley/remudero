# Fix round: security-policy verdict and no-log cause — sites on main

Read-only recon (W1-T18690). Lines are as of this worktree's HEAD (94c935cc51) and drift; every site below still holds.

## The verdict a fix round carries

- `withCodeqlAlertEvidence` — `src/lib/sweep.ts:22814`. For a `security-merge-policy` failure (`SECURITY_MERGE_POLICY_CONTEXT`)
  with no log text it writes `<state>: <reason>` (or `verdict unread`) into `logTail`
  (`security-merge-policy failed at this head (...)`, lines 22836-22843). When alerts were read at this head
  it replaces the entry with one entry per alert instead (lines 22822-22833). Holds.
- Called from `src/cli/commands/fix.ts:2355`: `withCodeqlAlertEvidence(pr, pr.ciFailures ?? [])`. Also from
  `src/lib/sweep.ts:35355`. Holds.

## The verdict's source

- `securityMergePolicyRefusal` — `src/lib/open-prs-rest.ts:1394`. It picks the newest `security-merge-policy`
  status and parses its `<state>: <reason>` description with `/^(blocked|unknown): (\S+)/`. It returns a refusal
  only when the status state is FAILURE (blocked) or ERROR (unknown). Holds.
- Its production caller feeds `OpenPrView.securityMergePolicy`: `src/lib/tick-read-worker.ts:3157`. Holds.
- The producer of the description is `.github/workflows/security-merge-policy.yml`.

## The no-log cause

- `describeCiLogUnavailable` — `src/lib/sweep.ts:9697`. The `no-job-id` kind reads "log NOT read: this check
  reported no Actions job id, so no log fetch was attempted". Holds.
- The default is assigned in `src/lib/tick-read-worker.ts:1671`:
  `let logUnavailable: CiLogUnavailableCause | undefined = { kind: "no-job-id" };`. A status context has no
  Actions job, so the cause stays `no-job-id`. Holds.

## The render

- `src/lib/prompt-render.ts` (`renderFixPrompt`, lines 877-888): `writtenVerdict` is built when
  `f.logUnavailable` is set and `f.logTail.trim() !== ""`. It is neutralized and rendered inside the CI-log
  fence BEFORE the `describeCiLogUnavailable` (log NOT read) sentence. An empty tail renders as before. Holds.

## The pin

- `test/worker/a-fix-round-shows-a-red-security-policy-verdict-beside-its-no-log-cause.test.ts`, added by
  2f956cc2b8 (#23707). The name pattern is `a-fix-round-shows-a-red-security-policy-verdict-beside-its-no-log-cause`.
  Its four criteria (titled `W1-T15239 criterion 1..4`: verdict renders before the cause; inside the fence with the
  treat-as-unknown line still following; empty tail unchanged; fence markers neutralized) all hold on main:
  run at this HEAD, 4 tests, 4 pass, 0 fail.

## The missing task record

`plan/tasks.d` holds no W1-T15239 record in this worktree (`ls plan/tasks.d | grep -c T15239` prints 0). The
absence is owned by proposal P68 (`plan/proposals.d/P68-recon-dispatched-without-record.yaml`, "Recon and
implement workers are dispatched without the task record they exist to scope"), which lists W1-T15239. It is
recorded here rather than worked around; no record is created by this note.
