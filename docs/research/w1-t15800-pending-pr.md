# W1-T15800 acceptance and pending-PR behavior

Evidence checked on 2026-12-18. The comparison below reads repository objects at
`b1fc760ab0a051d4072b0acb67aa04f41cf8e84e` (the cited head) and
`65d10d8689ee2df9ec6eef0241297bf8ff41f6ef` (this checkout's starting HEAD).
It establishes source behavior, not a deployed observation or a live queue reproduction.

## Acceptance provenance

authoritative task record: the original host-side W1-T15800 record was not retrieved; the governing PR acceptance was recovered from GitHub's stored body of [PR #22450](https://github.com/craigoley/remudero/pull/22450).

The GitHub PR metadata read identifies branch `run-W1-T15800-1797395446782`, head
`1fe6c3e303f00251836ae615c34cc6bbfefa7d0b`, and the exact body trailer
`Remudero-Task: W1-T15800`. GitHub reports it merged at 2026-12-16 05:14:47 UTC,
with merge commit `642a11caf6559e4cdc4dda689ff2d9297080fa5f`.
These API fields establish the task association and merge state independently of commit titles.

The stored title is “Report whether ops landings should run while a public redesign PR is pending.”
Its acceptance block contains the following criteria and proofs, transcribed verbatim:

1. the report states whether a pending public redesign PR or waiting public landing holds ops landings today, with file and line for each read on that path
   - `grep: ops-landing-current-behavior in docs/research/ops-landing-independence-while-public-redesign-pr-pending.md`
2. the report states how long such a hold can last and whether the Architect is asked again for work that is discarded during it
   - `grep: ops-landing-hold-cost in docs/research/ops-landing-independence-while-public-redesign-pr-pending.md`
3. the report gives one recommendation, independent or coupled, with its reason, and for independent names the files and behaviors a later change must keep
   - `grep: ops-landing-independence-verdict in docs/research/ops-landing-independence-while-public-redesign-pr-pending.md`

The [stored review evidence](https://github.com/craigoley/remudero/pull/22450#issuecomment-7759991294)
names the same PR head and marks each criterion `met: true`, with
`proof_exec: executed_pass`, `partially_executed: false`, and no unmet criteria.
The [posted review](https://github.com/craigoley/remudero/pull/22450#pullrequestreview-6365226093)
also records PASS for all three. This is acceptance evidence for the report at that head;
it is not evidence that independent scheduling was implemented.

Retrieval gap: `git grep -l -F W1-T15800 <ref> -- plan` found no match in the
6,352 tracked plan files at either the cited head or this checkout's starting HEAD.
The positive control `W1-T5071` matched six plan files at each ref. This checks the public
checkout's plan corpus only; it cannot establish absence from the separate ops catalog.
No original run transcript or raw ops task record was obtained. The recovered PR acceptance
therefore establishes the reviewed contract, but cannot certify byte-for-byte identity with
the original host-side record or recover any omitted acceptance text.

## Expected behavior and source comparison

pending-PR behavior conclusion: W1-T15800 requires a report describing the existing hold and recommending independent or coupled scheduling; its accepted recommendation is independence, while the cited head still couples new ops redesign submissions to public pending/waiting state.

The cited head is a code baseline, not the report's PR head: `git show` identifies it as
[commit b1fc760](https://github.com/craigoley/remudero/commit/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e),
dated 2026-12-16 04:26:49 UTC. The report path does not exist in that tree.
The later [merge commit](https://github.com/craigoley/remudero/commit/642a11caf6559e4cdc4dda689ff2d9297080fa5f)
adds the report and its docs index entry without changing runtime source.
The [accepted report](https://github.com/craigoley/remudero/blob/1fe6c3e303f00251836ae615c34cc6bbfefa7d0b/docs/research/ops-landing-independence-while-public-redesign-pr-pending.md)
explicitly recommends independent submissions and reserves implementation for a later change.

The production data path at the cited head is:

| Source at b1fc760 | Observed behavior |
| --- | --- |
| [src/run-task.ts:28327–28337](https://github.com/craigoley/remudero/blob/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e/src/run-task.ts#L28327-L28337) | The redesign command supplies the real Architect, constructs `productionPlanGardenOps`, passes it into `redesignGardenSpec`, and awaits the pass and `ops.settled()`. |
| [src/lib/plan-gardener.ts:685–720](https://github.com/craigoley/remudero/blob/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e/src/lib/plan-gardener.ts#L685-L720) | The real producer reads the configured destination's ops snapshot, rejects duplicate public IDs, verifies its pin, and reads sole-task shard bytes at that pin. |
| [src/lib/redesign-gardener.ts:1153–1159](https://github.com/craigoley/remudero/blob/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e/src/lib/redesign-gardener.ts#L1153-L1159) | An `ok` ops snapshot supplies the combined inventory. These inputs can reach the planner in production. |
| [src/lib/gardener.ts:1543–1580](https://github.com/craigoley/remudero/blob/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e/src/lib/gardener.ts#L1543-L1580) | Waiting landings are reconciled and the pending PR state is read. Merge/close can clear a decision PR; unchanged cheap inputs can skip inventory. |
| [src/lib/gardener.ts:1623–1637](https://github.com/craigoley/remudero/blob/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e/src/lib/gardener.ts#L1623-L1637) | After inventory and judgment, an unchanged trusted fingerprint returns early; otherwise surviving `state.pending` or `state.waiting` forces an empty plan for all destinations. |
| [src/lib/gardener.ts:1692–1703](https://github.com/craigoley/remudero/blob/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e/src/lib/gardener.ts#L1692-L1703) and [src/lib/redesign-gardener.ts:1184–1239](https://github.com/craigoley/remudero/blob/b1fc760ab0a051d4072b0acb67aa04f41cf8e84e/src/lib/redesign-gardener.ts#L1184-L1239) | `apply` requires an acting class and nonempty draft. Ops submission through `opsSeam.land` is inside `apply`, so the empty plan prevents new ops submissions. |

Separate public accounting does not bypass that gate: `pendingTargets` and scorecard signatures
filter public actions at `src/lib/redesign-gardener.ts:1175–1182` in the cited tree.
Already submitted ops promises remain awaited by `settled()`;
`src/lib/plan-gardener.ts:722–740` records and drains those promises.
The hold applies to new submissions from this redesign pass, not every ops mechanism.

The hold-cost findings also agree with the cited source. An observed open decision PR becomes
eligible for release after 24 hours from recording (`src/lib/gardener.ts:1084–1085,1122–1132`).
Unknown PR state does not qualify; inventory runs before timed judgment and can fail first
(`1575–1595`), so 24 hours is not a service guarantee. A waiting landing has no timeout in
`settleGardenWaiting` (`1830–1843`): it persists while a matching staged file has no PR URL,
converts to pending on a URL, or clears when no matching files remain.

Repeated Architect work is possible, not inevitable. Inventory precedes the empty-plan gate
(`src/lib/gardener.ts:1580,1631`), and redesign's cheap fingerprint includes an hourly bucket
(`src/lib/redesign-gardener.ts:1151`; `src/lib/gardener.ts:1252–1256`). An admitted inventory
asks about at most two candidates (`src/lib/redesign-gardener.ts:58,844–846`); successful
amend/retire/split outcomes do not themselves write judged rows (`950–953`). If still eligible,
an action discarded by the public hold can therefore incur another question on a later pass.

At this checkout's starting HEAD, the same relevant path remains: real ops wiring at
`src/run-task.ts:28363–28373`, snapshot inventory at `src/lib/redesign-gardener.ts:1245–1251`,
empty-plan gate at `src/lib/gardener.ts:1644–1646`, guarded `apply` at `1705–1716`, and
`opsSeam.land` inside that application at `src/lib/redesign-gardener.ts:1314–1333`.
These lines were re-read rather than copied from the older report's drifting citations.

Thus the source agrees with the accepted report's description of coupled scheduling and
differs from its recommended future independent scheduling. The recovered acceptance does
not make that difference an implementation failure of W1-T15800. Its recommendation retains
public serialization, one shared Architect budget, destination/pin safeguards, and separate
ops outcome and signature tracking, as detailed in the accepted report's preservation table.

## W1-T15800 ops-catalog record

Rechecked on 2026-12-21. The private catalog `craigoley/remudero-ops` was read
through the connected GitHub service, read-only. Its `refs/heads/main` (the
catalog's origin/main) resolved to commit
`46daca5d6240e0d5632a2cb4c87c80cb33c270ce`. A recursive Git tree read at that
commit was not truncated and located the task record:

- Path: `plan/tasks.d/W1-T15800-report-whether-ops-landings-should-run-while-a-public-redesign-pr-is-pen.yaml`
- Blob SHA: `b07062d9a08c99b0731f1a91ba58f60ba8cb5f96`

The record was fetched by that pinned commit, and the returned blob SHA matched
the tree entry. Only its acceptance block is reproduced below. The earlier
retrieval-gap section remains the historical finding from 2026-12-18.

## W1-T15800 acceptance comparison

The catalog record's acceptance block, verbatim (including YAML indentation):

```yaml
  acceptance:
    - claim: "the report states whether a pending public redesign PR or waiting public landing holds ops landings today, with file and line for each read on that path"
      proof: "grep: ops-landing-current-behavior in docs/research/ops-landing-independence-while-public-redesign-pr-pending.md"
    - claim: "the report states how long such a hold can last and whether the Architect is asked again for work that is discarded during it"
      proof: "grep: ops-landing-hold-cost in docs/research/ops-landing-independence-while-public-redesign-pr-pending.md"
    - claim: "the report gives one recommendation, independent or coupled, with its reason, and for independent names the files and behaviors a later change must keep"
      proof: "grep: ops-landing-independence-verdict in docs/research/ops-landing-independence-while-public-redesign-pr-pending.md"
```

Each catalog claim and proof was compared as an exact string with the three
criteria transcribed in Acceptance provenance above and with the freshly read
GitHub stored body of [PR #22450](https://github.com/craigoley/remudero/pull/22450).

| Criterion | Claim difference | Proof difference |
| --- | --- | --- |
| 1: current behavior | None; identical text. | None; identical pattern and report path. |
| 2: hold cost | None; identical text. | None; identical pattern and report path. |
| 3: recommendation and preservation | None; identical text. | None; identical pattern and report path. |

The only representation difference is formatting: the catalog uses YAML
`claim`/`proof` mappings with quoted strings; the PR body uses one bullet per
criterion with ` | ` between claim and proof; this note uses numbered criteria
with nested proof bullets. No acceptance wording, proof, order, or additional
criterion differs. This closes the original record-comparison gap.

## W1-T15800 stored-proof re-run

Re-run on 2026-12-21 against the accepted report at local `origin/main`, commit
`76b06acedc9148b175dbe506e1c04e0e5f806f53`. HEAD matched that ref
(ahead/behind: 0/0). This identifies the measured repository snapshot;
the public remote's current main was not refreshed.

Report: `docs/research/ops-landing-independence-while-public-redesign-pr-pending.md`.
Its blob SHA at that ref is `745fce19f6d8219998690329c263ec8536854a03`.

The exact bytes from `git show origin/main:<report>` were materialized under the
same relative report path in a temporary directory. Each stored proof was run
there with the executor's basic-regex invocation, independently of the stored
review results:

```sh
grep -arn -- 'ops-landing-current-behavior' docs/research/ops-landing-independence-while-public-redesign-pr-pending.md
grep -arn -- 'ops-landing-hold-cost' docs/research/ops-landing-independence-while-public-redesign-pr-pending.md
grep -arn -- 'ops-landing-independence-verdict' docs/research/ops-landing-independence-while-public-redesign-pr-pending.md
```

| Stored proof | Result | Exit status | Matching output |
| --- | --- | --- | --- |
| `ops-landing-current-behavior` | PASS | 0 | `9:## ops-landing-current-behavior` |
| `ops-landing-hold-cost` | PASS | 0 | `49:## ops-landing-hold-cost` |
| `ops-landing-independence-verdict` | PASS | 0 | `94:## ops-landing-independence-verdict` |

All three stored proofs pass on the named repository blob. These grep results
establish the stored report acceptance proofs, not implementation of the report's
recommended scheduling change. Temporary proof files were removed after execution;
no ledger evidence was needed.
