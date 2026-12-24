# Ops-catalog task record delivery

Recon and implement should receive the bound ops contract inline. Recon should use a held-record notice when it has only the task identity.

## Clauses

W1-T15251 requires a notice-only recon record line. Its acceptance clauses read:

> a recon prompt for an ops-catalog task states that its record is held in the private ops catalog and is not in this worktree
>
> the held-record line carries no ops checkout path and no record body, only the task identity the TASK line already carries

[W1-T15251 ops-catalog record](https://github.com/craigoley/remudero-ops/blob/e6eb49bafac484c977dd8bffb75649f660b09b83/plan/tasks.d/W1-T15251-recon-names-an-ops-catalog-task-s-record-as-held-privately-instead-of-po.yaml)

W1-T14812 requires inline delivery in recon. Its first acceptance clause reads:

> renderReconPrompt given an ops-catalog contract renders the task's title, files, every claim with its exact proof and the design, and no 'RECORD IS AT' line; on origin/main it renders only the tasks.d/ pointer

The reference to `origin/main` describes the baseline at filing. The prior investigations explain why the catalog label cannot serve as a worker path. [W1-T14812 ops-catalog record](https://github.com/craigoley/remudero-ops/blob/e6eb49bafac484c977dd8bffb75649f660b09b83/plan/tasks.d/W1-T14812-an-ops-task-recon-brief-carries-its-own-contract.yaml) · [W1-T16298 recon](w1-t16298-task-record-missing.md) · [W1-T16288 audit](../audits/w1-t16288-record-location.md)

## Conflicting tests

- `W1-T14795 criterion 1: an ops task's rendered context carries its whole contract inline, never a tasks.d/ pointer` checks the implement record block. [`test/worker/run-task/an-ops-task-implement-brief-carries-its-own-contract.test.ts`](../../test/worker/run-task/an-ops-task-implement-brief-carries-its-own-contract.test.ts)
- `W1-T14812 criterion 1: an ops recon prompt carries title, files, every exact claim and proof, and design inline` checks a supplied ops contract with a task fixture whose `catalog` is unset. [`test/worker/an-ops-task-recon-brief-carries-its-own-contract.test.ts`](../../test/worker/an-ops-task-recon-brief-carries-its-own-contract.test.ts)
- `the held-record line carries no ops path and no record body` expects the same notice with and without a supplied contract when `task.catalog` is `ops`. The contract-present case conflicts with W1-T14812. [`test/recon-names-its-task.test.ts`](../../test/recon-names-its-task.test.ts)
- `W1-T14811 criterion 2: the loaded ops falsifier reaches the inline contract beside its design` checks that the loader's falsifier reaches the rendered block. [`test/plan/the-plan-loader-keeps-a-records-falsifier.test.ts`](../../test/plan/the-plan-loader-keeps-a-records-falsifier.test.ts)
- `the ops-catalog inline contract renders byte-identically` pins the shared renderer's block. [`test/recon-degrade.test.ts`](../../test/recon-degrade.test.ts)
- `a composed ops task keeps its inline contract in the implement context` checks the block at implement dispatch after catalog composition. [`test/worker/run-task/a-composed-ops-task-keeps-its-inline-contract.test.ts`](../../test/worker/run-task/a-composed-ops-task-keeps-its-inline-contract.test.ts)

At public HEAD `4268574c30ac0df48af71e73b02c62f9c04724c5`, a successful ops lookup sets `task.catalog` to `ops`. The runner builds `opsTaskContract` from that same lookup and passes both the tagged task and the contract to `renderReconPrompt` at the recon spawn. The renderer selects the held notice first, so the supplied contract never reaches `renderTaskRecordContext` there. Implement passes the contract to the shared renderer through its context builders and delivers it inline. [Catalog lookup](../../src/lib/task-lookup.ts#L208) · [Runner](../../src/cli/commands/run-task-verb.ts#L6153) · [Recon renderer](../../src/lib/prompt-render.ts#L1241) · [Shared renderer](../../src/lib/task-record-context.ts#L55)

## Ruling

**Option (a).** Ops-catalog contracts stay inline on both worker paths. Narrow W1-T15251's notice-only scope to exclude tasks with a supplied ops contract. The notice remains the recon renderer's fallback for a known ops identity without a contract. Both forms suppress the ops record pointer. An unreadable lookup still follows the runner's existing error path.

The runner already supplies the same bound record to both paths. Giving that contract precedence lets recon read the exact criteria before its observations reach implement, while the authoritative shard stays private and public-catalog prompts keep their existing bytes. The implementation follow-up is **Prefer the bound ops contract at recon spawn**.

## Follow-up

**Prefer the bound ops contract at recon spawn.** In `renderReconPrompt`, give a supplied ops contract precedence over the held-record notice and render it via `renderTaskRecordContext`. Leave implement delivery and public record handling intact.

- In [`test/worker/an-ops-task-recon-brief-carries-its-own-contract.test.ts`](../../test/worker/an-ops-task-recon-brief-carries-its-own-contract.test.ts), pass the production-shaped `catalog: "ops"` task with its contract and prove the block renders even with a stale pointer argument. Keep the historical pointer check on a separate untagged task.
- In [`test/recon-names-its-task.test.ts`](../../test/recon-names-its-task.test.ts), limit the notice-only assertion to an ops identity without a contract, including when a stale private path is supplied.
- In [`test/worker/run-task/a-composed-ops-task-keeps-its-inline-contract.test.ts`](../../test/worker/run-task/a-composed-ops-task-keeps-its-inline-contract.test.ts), assert at the captured recon spawn that the contract from the bound composed lookup reaches the worker without a record pointer. Keep the implement dispatch assertion.
