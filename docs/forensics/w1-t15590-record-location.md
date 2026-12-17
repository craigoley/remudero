# W1-T15590 task record location

record-verdict: found

ops-catalog-read: df64ea4b12442989cbb1a8b509c9f64dfadf07e8

record-source: craigoley/remudero-ops:plan/tasks.d/W1-T15590-record-the-root-cause-of-the-inbox-recommendation-dedup-defect-before-a.yaml @ df64ea4b12442989cbb1a8b509c9f64dfadf07e8

## Read results

- **Public plan — absent.** At public `origin/main` commit
  `3ca224a2148bd1b7f7c63627b67b543839d9f029`, a literal search for `W1-T15590`
  in `plan/tasks.yaml` and `plan/tasks.d/*.yaml` exited 1. The same search
  found control ID `W1-T279` in the monolith and `W1-T13944` in its shard.
- **Unauthenticated catalog API — unreadable.** Using `readBranchSha` with
  `defaultOpsCatalogApi` and an HTTP GET executor, the request for
  `repos/craigoley/remudero-ops/git/ref/heads/main` returned HTTP 404.
  The reader returned `unreadable` with HTTP status class `4xx`.
- **Authenticated catalog read — found.** The GitHub connector resolved ops
  `main` to the commit above and returned the shard at that pinned commit.
  Its blob ID `a5bb443a364d509580c8f16dab3825e1478ab348` matched the blob
  at the same path and commit in the local ops checkout.

## Defect scenario from the record

> the existing test covers deduplication only for an
> unchanged fingerprint and cannot prove the cause is fixed. The originating task's record is
> not in this checkout, so the cause is recorded before any test is drafted against it. Already
> read: the fingerprint in src/lib/inbox-recommendation.ts covers the proposal id, summary, lane
> and, for a task id, the shard blob; backfillRecommendations skips a refused item at its
> recorded fingerprint.

## Acceptance criteria from the record

```yaml
  acceptance:
    - claim: docs/inbox-recommendation-root-cause.md has a Root cause section that names the defect's function and line range in src/lib/inbox-recommendation.ts
      proof: "grep: Root cause in docs/inbox-recommendation-root-cause.md"
    - claim: the section states the PR head commit ea6125caa2e6f290eb4e46ce501ba94781cb9a8d it was read against, or says that commit was unreadable
      proof: "grep: ea6125caa2e6f290eb4e46ce501ba94781cb9a8d in docs/inbox-recommendation-root-cause.md"
    - claim: the section says why the existing test cannot fail when the cause is present
      proof: "grep: cannot fail in docs/inbox-recommendation-root-cause.md"
    - claim: the section names exactly one discriminating test title that fails on the pre-fix behaviour
      proof: "grep: discriminating test in docs/inbox-recommendation-root-cause.md"
```
