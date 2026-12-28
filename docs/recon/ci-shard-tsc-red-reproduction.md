# CI shard TypeScript failure reproduction

The hosted Typecheck step passed with no TypeScript diagnostics at the requested commit.

ci-shard-tsc-red-verdict: not-reproduced

## Reproduction source

The `main` push CI run checked out `bf6d93b2eda2265bb9aec08ca7f5929a07e5051f`.
The `ci-shard (1/8)` job log shows the checkout SHA and the invocation
`npx tsc -p tsconfig.json --noEmit`. GitHub records the Typecheck step as
successful. The log advances from that invocation to the next step without
compiler output. All eight `ci-shard` checks listed for this SHA succeeded.
[CI run 51590544086](https://github.com/craigoley/remudero/actions/runs/51590544086) ·
[Shard 1 Typecheck log](https://github.com/craigoley/remudero/actions/runs/51590544086/job/159454886895#step:14:1)

## W1-T15123 owned-set comparison

The owned-set contains all three paths changed by merged PR #23730
(`63250984f6eac719b4eb5177166e1a14eb82d38c`).
[PR #23730 changed files](https://github.com/craigoley/remudero/pull/23730/files)

- `scripts/write-only-ledger-step-baseline.json`
- `src/lib/sweep.ts`
- `test/sweep/ci-shard-tsc-red-naming-no-owned-file-stands-down.test.ts`

The Typecheck step named no diagnostic paths, so there were zero paths to
compare with the owned-set. The run provides no diagnostic evidence about
ownership of the reported failure.
