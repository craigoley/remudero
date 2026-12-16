# W1-T16099 task record lookup

verdict: FOUND

The authoritative record is in `craigoley/remudero-ops` at
`plan/tasks.d/W1-T16099-the-pre-push-proof-precheck-judges-the-pushed-commit-rather-than-the-checkout-head.yaml`.
The blob is `28661131d9c8e22ef274786f764aa519558d35e5`, read from the ops
checkout's `origin/main` at `5f72b898c996c748af2e63f87afc2e666ab31264`.
Commit `9fdbc60f09065dbe32b7a2f291a5602059752b4b` introduced the record.
The ops repository's `CLAUDE.md` identifies its `plan/` as the home for
fleet task contracts, including new tasks that change core code.

## Search on 2026-12-16

1. **Plan at `origin/main`.** Ran
   `git grep -i -F -n W1-T16099 origin/main -- plan/tasks.yaml plan/tasks.d`
   from both checkouts. The match count was **0 lines** in core at
   `b4472e285f58037202717d25d86a374dbd0d924b` and **16 lines** in ops at
   the snapshot above. The same query for `W1-T3887` returned 7 and 2 lines
   respectively. The core snapshot matched the remote main tip. The ops
   remote rejected authentication, so the ops result is pinned to the local
   remote-tracking ref.
2. **Git history.** Ran
   `git log --all --fixed-strings --grep=W1-T16099 --format='%H %s'`
   with no date cutoff. The match count was **7 commits** in core and
   **8 commits** in ops. Ops history for the record path, checked with
   `git log -1 --diff-filter=A --format=%H origin/main -- <record-path>`,
   returned the introducing commit above.
3. **Live ledger and rotated slices.** The host lookup is
   `rmd ledger-grep W1-T16099`, over the deduplicated union of
   `ledger.*.ndjson.gz`, `ledger.*.ndjson` and `ledger.ndjson` in the host
   state directory. The match count is **unmeasured** because this worker's
   read policy excludes that directory. No files from any of the three
   forms could be checked. The plan blob establishes the verdict.

## Filed acceptance block

The pre-push proof precheck judges the pushed commit rather than the checkout HEAD

```yaml
  acceptance:
    - claim: "proof-resolve-precheck.mjs given --head-sha <sha> reads the task's criteria, the diff (base...sha), the head commit message and every proof's target at that sha, not at the checkout's HEAD; a push of a commit whose new test file and grep target exist only in that commit, made from a checkout whose HEAD is main, exits 0; on origin/main the same push is refused with 'the test file ... does not exist' and 'grep finds no match'"
      proof: "grep: --head-sha in scripts/proof-resolve-precheck.mjs"
    - claim: "hooks/pre-push passes the pushed ref's local sha (its head_sha) to proof-resolve-precheck.mjs as --head-sha, so a push of <sha>:refs/heads/<branch> from any checkout is judged at <sha>"
      proof: "unit test: the hook hands the precheck the sha it is pushing"
    - claim: "invariant:head-push-unchanged — with no --head-sha (a plain git push of the checked-out branch) the precheck judges HEAD and prints the same verdict lines as on origin/main"
      kind: guard
      proof: "grep: W1-T16099 criterion 3 in test/review/the-pre-push-proof-precheck-judges-the-pushed-commit-rather-than-the-checkout-head.test.ts"
```

This lookup dispatches no implementation. The operator question “Could you
restore or re-file the record?” applies only to a NOT-FOUND lookup.
