# Ops-catalog record for W1-T13525

W1-T13525 was found in the private ops catalog through the authenticated GitHub connection on 2026-12-15.

## Located record

- Repository: `craigoley/remudero-ops` (repository ID `1377287276`; default branch `main`).
- Pinned main commit: `24cabea87af1a84907f052950a82487f9e6fc77d`.
- Record: `plan/tasks.d/W1-T13525-a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.yaml`.
- Blob: `6e02c00e92bd9f7ab48451f03191e36886a7b0a1`.
- Lookup outcome: found; the record bytes were read successfully. This is a targeted record lookup, not a full `readOpsCatalogSnapshotAsync` validation of the catalog.

Title (verbatim):

> The ci-friction gardener drops a round whose pull request's own diff reaches the failing test, as it already drops a test's birth round, and never names a .github/workflows/ file as a remedy's owner: a workflow-owned cause names the script its job runs or escalates as having no owner, so no ci-friction remedy lands in the operator-build hold

The repository metadata and main commit were read first. A recursive GitHub tree request at that commit located the shard; the response reported `truncated: false`. The shard was then read at the same commit and its original `id: W1-T13525` confirmed. The public repository's task directory is not the source of these criteria.

## Reproduce the read

With authenticated GitHub access to the private repository, this GET returns the pinned record's YAML bytes:

```sh
gh api --method GET \
  -H 'Accept: application/vnd.github.raw+json' \
  'repos/craigoley/remudero-ops/contents/plan/tasks.d/W1-T13525-a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.yaml?ref=24cabea87af1a84907f052950a82487f9e6fc77d'
```

The equivalent GitHub connector call used for the successful read was:

```text
github.fetch({
  url: "https://github.com/craigoley/remudero-ops/blob/24cabea87af1a84907f052950a82487f9e6fc77d/plan/tasks.d/W1-T13525-a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.yaml"
})
```

These commands describe the successful connector read and its shell equivalent; no local ops checkout or denied host configuration was read.

## How ops main is read

The W1-T14617 checkout path is [readOpsCheckoutAtMainSync](../../src/lib/ops-checkout-at-main.ts), defined at line 113 in this checkout. It resolves `refs/remotes/origin/main` from the checkout's Git ref files, pins that SHA, traverses its tree, and reads and verifies the requested blobs directly from the Git object store. It spawns no Git process and does not fetch. Consequently, its freshness is that of the existing tracking ref, rather than a live remote read.

For an already available, authorized ops checkout, this call returns the record and the SHA it read:

```ts
import { readOpsCheckoutAtMainSync } from "./src/lib/ops-checkout-at-main.ts";

const path = "plan/tasks.d/W1-T13525-a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.yaml";
const result = readOpsCheckoutAtMainSync(opsCheckoutDir, { paths: [path] });
const record = result.files.get(path);
if (record === undefined) throw new Error("W1-T13525 absent at " + result.sha);
console.log(result.sha);
console.log(record.text);
```

Here `opsCheckoutDir` must be supplied by the host owning that checkout; this illustrative call was not executed in this run. With the default options, only main's tracked bytes are returned. The optional `untracked: true` admits working-tree bytes only for paths tracked by neither main nor HEAD. The async sibling `readOpsCheckoutAtMain` fetches `refs/heads/main` into `refs/remotes/origin/main` first, then lists and reads files at the pinned commit.

At this checkout, [sweep.ts](../../src/lib/sweep.ts) does **not** call `readOpsCheckoutAtMainSync` directly. Its `readContractTask` (lines 3930–3942) checks the public plan, then `readBoundOpsCatalog(...).plan?.byId.get(taskId)`. The binding helper (lines 2990–2995) requires an `ok` snapshot whose repository matches the configured destination. This is the current path rather than the older direct checkout-reader call described in the follow-up.

The production snapshot producer is [the daemon command](../../src/cli/commands/daemon.ts): it creates `createOpsCatalogShadowSource({ repository }, deps.opsCatalogApi)` at line 2675, refreshes it through the filing feed, and supplies `currentOpsCatalog` through `opsCatalogForContract` at lines 2692–2697. Thus the sweep receives the source's actual snapshot.

[readOpsCatalogSnapshotAsync](../../src/lib/ops-catalog-source.ts), defined at line 831, and `createOpsCatalogShadowSource` use the API snapshot machinery. It reads repository metadata to choose the **default branch**, pins its commit, reads the plan monolith and shard trees/blobs, verifies blob bytes, and rechecks the branch ref before accepting the strict parsed plan. The default branch was verified as `main` for this lookup; it is not hard-coded as main in that API reader. Failed reads carry an outcome such as `unreadable` or `auth_missing`, rather than establishing that a task is absent.

## Acceptance criteria

The following is the record's acceptance block verbatim, including its proof strings:

```yaml
  acceptance:
    - claim: "A round whose pull request's own diff changed the failing test file or a src/ or scripts/ module that test imports at runtime (redAttribution answers diff-reaches) is dropped before pricing, as a birth round is today; a round whose diff is unread, or reaches neither, is kept and priced as on origin/main"
      proof: "grep: W1-T13525 criterion 1 in test/gardeners/a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.test.ts"
    - claim: "A cause whose every round was its own pull request's red is not filed, and the pass ledgers one ci-friction row naming those pull requests and the paths each diff reached"
      proof: "grep: W1-T13525 criterion 2 in test/gardeners/a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.test.ts"
    - claim: "No ci-friction shard names a .github/workflows/ path in files: when the owner search answers the workflow that declares the job, the shard names the src/ or scripts/ file that job's run steps invoke, and a job whose steps invoke none escalates as having no owner instead of filing"
      proof: "grep: W1-T13525 criterion 3 in test/gardeners/a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.test.ts"
    - claim: "invariant:a-red-the-diff-cannot-reach-still-files — a round on a pull request whose diff reaches neither the failing test nor its imports is priced and filed exactly as on origin/main, and the workflow owner search still answers the declaring workflow (its suite passes unedited)"
      proof: "grep: W1-T13525 criterion 4 in test/gardeners/a-ci-friction-round-whose-own-diff-reaches-the-failing-test-is-not-friction.test.ts"
```

The block records W1-T13525's contract. This research does not rerun or certify those implementation proofs.

