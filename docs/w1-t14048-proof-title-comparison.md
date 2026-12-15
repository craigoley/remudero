# W1-T14048 acceptance proof and test title comparison

The repository-native ops-catalog lookup is unreadable in this worker environment;
the proof comparison stops at that outcome.

## Record location

On 2026-12-15, `findTaskInCatalogs("W1-T14048", ...)` from
`src/lib/task-lookup.ts` returned **`outcome: unreadable`**, with
**`reason: ops-auth_missing`**. Its fresh ops read uses
`readOpsCatalogSnapshotAsync` from `src/lib/ops-catalog-source.ts`;
`auth_missing` is the catalog refusal code, not evidence that the task is absent.

The lookup used the public plan loaded from `plan/tasks.yaml`, including its
shards, and an isolated temporary destination configuration naming
`craigoley/remudero-ops`. It used `defaultOpsCatalogApi()` with its real transport,
without an injected record or snapshot. The temporary directory was removed
after the lookup. No private host state was read, and no catalog was cloned or
modified. No last-good snapshot supplied a record.

The inspected checkout and locally stored `origin/main` both name
`ef298fe44f2f0b8a12213685b0ed8dd506e798aa`; the requested report was absent before
this edit. This identifies the local base, not live upstream freshness.

## Proof-to-title table

Not evaluated. The task requires stopping when the native lookup outcome is not
`found`, so no acceptance proofs are inferred from test names or copied from the
recon report. There is no proof-to-title table to populate from this lookup.

Both named test files were read at the inspected base. Their observed title
schemes are:

| Test file | Observed title scheme | Top-level titles |
| --- | --- | --- |
| `test/infra/the-deny-floor-routes-only-an-actual-gh-invocation.test.ts` | `W1-T14048: ...` | 3 |
| `test/ci/the-deny-floor-routes-only-an-actual-github-cli-invocation.test.ts` | `W1-T14048 criterion N: ...`, N = 1 through 4 | 4 |

These observations establish the two title schemes only; they do not establish
which titles an unreadable catalog record requires.

## Verdict

**Comparison stopped: `unreadable` (`ops-auth_missing`).** Exact, prefix-only and
missing proof counts are **not evaluated**, rather than zero. No proof is assigned
to either test file, and neither title scheme is treated as a match without the
native record. No tests or hooks were changed or executed for this comparison.
