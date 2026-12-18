# W1-T15534 authoritative task record

AUTHORITATIVE RECORD FINDING: found in the private ops catalog through the authenticated GitHub connection on 2026-12-17; the public catalog miss does not mean the task record is missing.

## Canonical location

| Evidence | Value |
| --- | --- |
| Repository | `craigoley/remudero-ops` (repository ID `1377287276`) |
| Default branch | `main`, verified from repository metadata |
| Pinned commit | `d0de36001c9be96a5fbaec41101ff37ffd594b74` |
| Record path | `plan/tasks.d/W1-T15534-trace-ops-only-change-signals-for-the-plan-gardener.yaml` |
| Record blob | `bb433f0285ee6cc6867f5ae5a1943b469665fcb7` |
| Original ID | `W1-T15534`, confirmed in the fetched record bytes |
| Title | Trace ops-only change signals for the plan gardener |
| Lookup outcome | Found; pinned record read succeeded |

The [pinned record](https://github.com/craigoley/remudero-ops/blob/d0de36001c9be96a5fbaec41101ff37ffd594b74/plan/tasks.d/W1-T15534-trace-ops-only-change-signals-for-the-plan-gardener.yaml)
is the authoritative contract, rather than the similarly named public investigation document.
This was a targeted lookup, not a full strict catalog validation by `readOpsCatalogSnapshotAsync`.
Private task fields are not reproduced here.

## Evidence linking the record to the work

The fetched record and the stored body of [PR #22424](https://github.com/craigoley/remudero/pull/22424)
have the same title and all three acceptance claim/proof pairs. Each proof names
`docs/forensics/plan-gardener-ops-fingerprint.md`, with these section patterns:

- `grep: ## Current due-check path in docs/forensics/plan-gardener-ops-fingerprint.md`
- `grep: ## Recommendation and bound in docs/forensics/plan-gardener-ops-fingerprint.md`
- `grep: ## Verification plan in docs/forensics/plan-gardener-ops-fingerprint.md`

GitHub's individual PR API reports `merged: true`, merged at `2026-12-16T01:52:20Z`,
with merge commit `a0f6f6f5580700debe2ac898f7dc9493f0e3dccf`. Its body carries the exact
`Remudero-Task: W1-T15534` trailer and its head branch is `run-W1-T15534-1797383521945`.
Reading that commit locally confirms the same task trailer and the addition of the
[public investigation](plan-gardener-ops-fingerprint.md). These independent joins establish
which task owns the supplied document; a filename resemblance or catalog status alone would
not establish that relationship. The section proofs also resolve in the document at this HEAD.

The public document investigates the plan gardener's ops-only change detection and proposes
future verification. It is the investigation's result, not a replacement task catalog.
This finding establishes its contract's location; it does not certify the proposed runtime fix.

## Sources searched and reproducibility

The inspected public checkout is `2c8a46069147e6f81aeb6184163435a2674e3dbc`.
Local `origin/main` is `7e9c4a198331043bce04ef37b4e9bfd4f1927fa7`, one commit ahead.
These are local snapshots, not a claim of current remote-main freshness.

1. Searched committed public `plan/tasks.yaml` and `plan/tasks.d/`, plus tracked docs,
   learnings and root plan/provenance documents, at both revisions for `W1-T15534`,
   `W1-T17281` and `plan-gardener-ops-fingerprint`. Neither task ID matched. The document
   path matched `docs/docs-index.json`. Positive control: the same public-plan search
   found `id: W1-T279` in `plan/tasks.yaml` at both revisions. The new finding's path
   is absent from local `origin/main`; its acceptance proof was not already satisfied there.
2. Read the existing public investigation and its introducing commit, then fetched PR #22424
   through the GitHub connection to verify merge state and the stored acceptance block.
3. Read [the operator guide's task lookup instructions](../operator-guide.md#looking-up-a-task-id)
   and `planDestinationRepository` in [plan-destination.ts](../../src/lib/plan-destination.ts).
   A public miss requires an ops lookup at one pin. The resolver reads host configuration;
   that configuration is denied to this worker and was not read. The checked-in
   [W1-T13525 lookup](ops-catalog-w1-t13525-record.md) supplied the repository lead instead.
4. Verified that repository's identity/default branch via GitHub, resolved `refs/heads/main`
   once, and requested its recursive Git tree at the pinned SHA above. The response had
   `truncated: false` and 4,728 entries, including the exact W1-T15534 shard and
   `plan/tasks.yaml`. Fetched the shard at that same SHA; its blob SHA matched the tree.
   Finding the exact original ID makes an exhaustive content scan unnecessary for this lookup.

To reproduce the decisive read with the connected GitHub fetch tool, use:

```text
https://github.com/craigoley/remudero-ops/blob/d0de36001c9be96a5fbaec41101ff37ffd594b74/plan/tasks.d/W1-T15534-trace-ops-only-change-signals-for-the-plan-gardener.yaml
```

No authoritative-record lead remains unresolved. This report does not claim complete historical
absence from the public plan, access to host configuration, or validation of every ops record.
