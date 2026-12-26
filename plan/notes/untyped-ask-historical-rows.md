# Census the untyped parked asks and name the files a repair would touch

## Duplicate check

The ops catalog contains this census as W1-T15965. On catalog revision
`df342cd33d2b9292e30d8effb9c7f58f6cf34365`, searches for `historical parked asks`,
`untyped` with `census`, and `untyped-ask-historical-rows.md` all resolved to
that task alone. The same catalog contains W1-T15830, whose title names the
failed-check follow-up. That task counts ledger events. W1-T14976 shipped the
release rule in #21031. This note records the inbox census under the existing
W1-T15965 task.

## Row census

The [November 26 regression](../../test/inbox/an-untyped-ask-retires-when-its-task-is-released.test.ts#L1)
records **283 of 760 parked asks (37.2%)** with no `verificationAsk` stamp.
It identifies `machine-judge:W1-T9939` as one example. This is a reported
host observation preserved in commit `7be11a41e5`. The raw snapshot and the
original command are unavailable in this checkout.

The registry census unit is one proposal ID with the form `verify-human:<task>`
or `machine-judge:<task>`. Count both families together and report each family
separately. [The registry reader](../../src/lib/inbox.ts#L4118) merges
`inbox-proposals.json` and the sibling `inbox-proposals.d/` by ID, giving the
shard precedence. Count a row as unstamped when `verificationAsk === undefined`.
The `untypedRelease` branch further excludes rows with `automaticRetirement`.
Missing stamps alone establish neither the date a proposal was filed nor its
current eligibility to retire.

This read-only query targets an authorized registry snapshot. Use the snapshot
timestamp with the result and verify the blob and shard directory against the
snapshot inventory before counting. For the November snapshot, 760 matching
IDs and the known unstamped example are positive controls.

```sh
node --import tsx --input-type=module - /path/to/snapshot/inbox-proposals.json <<'JS'
import { readFileSync } from 'node:fs';
import { loadProposalRegistry, parseProposalRegistryResult } from './src/lib/inbox.ts';

const registry = process.argv[2];
try {
  if (parseProposalRegistryResult(readFileSync(registry, 'utf8')).kind !== 'ok') {
    throw new Error('Invalid registry blob');
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error; // A shard-only snapshot can omit the blob.
}
const proposals = loadProposalRegistry(registry);
if (proposals.length === 0) throw new Error('No registry rows loaded');
for (const family of ['verify-human', 'machine-judge']) {
  const ids = new RegExp(`^${family}:[A-Za-z0-9][A-Za-z0-9-]*$`);
  const parked = proposals.filter(proposal => ids.test(proposal.id));
  const unstamped = parked.filter(proposal => proposal.verificationAsk === undefined);
  console.log({ family, parked: parked.length, unstamped: unstamped.length,
    untypedReleaseShape: unstamped.filter(proposal => !proposal.automaticRetirement).length });
}
JS
```

For a repair candidate count, join the latter subset by its task ID to the
selected public and ops plan and to that task's `ratify.approved` receipt with
`released: "verify-human"`. Apply the current classifier with the selected
inbox context to honor holds, prior decisions and lifecycle overrides. This
counts release candidates separately from the broad stamp inventory. The worker
could not read the host registry or release receipts, so the current totals and
family split remain unmeasured.

## Reproduced count

**Reject 31 as an inbox census.** The historical W1-T9939 scout record at
`1697ab4947d3d59de8b7bbf92a401ae14f373cc8` counts `main.health.escalated`
events in its trailing seven days, with 3 in the older half and 28 in the
newer half. The following queries located that source and the independent
parked-ask measurement. They read recorded tallies. The underlying host rows
were unavailable for replay.

```sh
git show 1697ab4947d3d59de8b7bbf92a401ae14f373cc8:plan/tasks.d/W1-T9939-scout-main-health-escalated.yaml |
  grep -anE '31 ledger rows|3 in the older half, 28 in the newer'
git grep -an '283 of the host' 7be11a41e5 -- \
  test/inbox/an-untyped-ask-retires-when-its-task-is-released.test.ts
```

## Production files

Line references are from `22d8ea37309db4796c46b0ecbcf8941a836e9b84`.

| File and line | Repair boundary |
| --- | --- |
| [`src/lib/inbox.ts:1534`](../../src/lib/inbox.ts#L1534) | A residual release-classification fix belongs in the existing `untypedRelease` predicate and its consuming guard at line 1535. Keep the family and task-ID match at line 1526, the typed producer and digest check at lines 1527–1530, the hold check at line 1505 and the own-task release receipt requirement. W1-T14976 already handles unstamped asks with that receipt. |
| [`src/lib/inbox-retirement.ts:76`](../../src/lib/inbox-retirement.ts#L76) | A repair that reissues a historical ask with verified producer provenance would use the maintained stamp boundary here. The registry write guard at [`src/lib/inbox.ts:4322`](../../src/lib/inbox.ts#L4322) accepts changed stamps only from a producer object. A count of unstamped rows supplies no such provenance, so there is no basis for a blanket backfill. |

The current producers already call the stamp helper at
[`src/lib/verify-human-judge.ts:426`](../../src/lib/verify-human-judge.ts#L426) and
[`src/lib/machine-filing-judge.ts:1028`](../../src/lib/machine-filing-judge.ts#L1028).
The deployed release producer writes the task-scoped receipt at
[`src/run-task.ts:38859`](../../src/run-task.ts#L38859), which the classifier
consumes via [`src/lib/inbox.ts:1004`](../../src/lib/inbox.ts#L1004). These are
existing inputs to the proposed repair boundary. A row-level result would be
needed to justify changing either boundary.
