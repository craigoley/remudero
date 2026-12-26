/**
 * W1-T16706: a task that was rebuilt under a new id never got a merge of its own, so it read unmerged after its
 * rebuild landed. A merged rebuild now credits the task it replaces.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { loadPlan, type Plan } from "#src/lib/plan.js";
import { projectPlan, projectTask, type CreditOverrideRow, type DeriveDeps, type GitHub, type PrRef } from "#src/lib/status.js";
import { withTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const OLD = "W1-T16706A";
const REBUILD = "W1-T16706B";
const SECOND = "W1-T16706C";
const SLUG = "craigoley/remudero";

const pr = (number: number, taskId: string, state = "MERGED"): PrRef =>
  ({ number, url: `https://github.com/${SLUG}/pull/${number}`, state, headRefName: `run-${taskId}-1798000000000` });

/** A gateway that knows exactly these pull requests: merged ones by trailer and branch, open ones by branch. */
function gateway(prs: PrRef[], over: Partial<GitHub> = {}): GitHub {
  const merged = prs.filter((p) => p.state === "MERGED");
  return fakeGitHub({
    findMergedByTrailer: (taskId) => merged.find((p) => p.headRefName!.includes(`-${taskId}-`)) ?? null,
    listMergedHeadBranches: () => merged,
    listOpenHeadBranches: () => prs.filter((p) => p.state === "OPEN"),
    prByRef: (ref) => prs.find((p) => p.url === ref || p.number === ref) ?? null,
    prBody: (url) => `Remudero-Task: ${prs.find((p) => p.url === url)?.headRefName!.split("-").slice(1, -1).join("-")}`,
    headRefName: (url) => prs.find((p) => p.url === url)?.headRefName,
    changedFiles: () => ["src/lib/status.ts"],
    ...over,
  });
}

/** Load a plan of OLD plus the named rebuilds, and hand back deps over a private, empty ledger directory. */
async function withPlan(
  rebuilds: Record<string, string>,
  run: (plan: Plan, deps: (github: GitHub, over?: Partial<DeriveDeps>) => DeriveDeps, dir: string) => void,
): Promise<void> {
  await withTempDir("t16706", (dir) => {
    const path = join(dir, "tasks.yaml");
    const record = (id: string) => ({ id, title: `task ${id}`, repo: "remudero", type: "implement", verify: "auto",
      depends_on: [], status: "queued", files: ["src/lib/status.ts"], ...(rebuilds[id] ? { rebuilds: rebuilds[id] } : {}) });
    writeFileSync(path, JSON.stringify([OLD, ...Object.keys(rebuilds)].map(record)));
    run(loadPlan(path), (github, over = {}) => ({ github, ledgerPath: join(dir, "ledger.ndjson"),
      writeCreditStore: () => {}, creditOverrideRows: () => [], ...over }), dir);
  });
}

const row = (task: string, number: number): CreditOverrideRow =>
  ({ task, pr: number, action: "remove-credit", reason: "not built", author_class: "operator" });

test("a merged rebuild credits the task it replaces", async () => {
  await withPlan({ [REBUILD]: OLD }, (plan, deps) => {
    const merged = pr(700, REBUILD);
    const projected = projectPlan(plan, deps(gateway([merged])));
    assert.deepEqual(projected.get(OLD), { taskId: OLD, source: "trailer", status: "merged", merged: true,
      rebuiltBy: REBUILD, prNumber: 700, prUrl: merged.url, prState: "MERGED" });
    assert.equal(projected.get(REBUILD)!.rebuiltBy, undefined, "the rebuild's own credit names no rebuild");
    assert.deepEqual(projectTask(plan, OLD, deps(gateway([merged]))), new Map([[OLD, projected.get(OLD)!]]),
      "the one-task projection gives the same answer and holds the named task only");
  });
});

test("a chain of rebuilds passes the merge credit down to the first task", async () => {
  await withPlan({ [REBUILD]: OLD, [SECOND]: REBUILD }, (plan, deps) => {
    const projected = projectPlan(plan, deps(gateway([pr(701, SECOND)])));
    assert.equal(projected.get(REBUILD)!.rebuiltBy, SECOND);
    assert.equal(projected.get(OLD)!.rebuiltBy, REBUILD);
    assert.equal(projected.get(OLD)!.prNumber, 701);
    assert.deepEqual(projectTask(plan, OLD, deps(gateway([pr(701, SECOND)]))).get(OLD), projected.get(OLD));
  });
});

test("an open rebuild credits nothing for the task it replaces", async () => {
  await withPlan({ [REBUILD]: OLD }, (plan, deps) => {
    const projected = projectPlan(plan, deps(gateway([pr(702, REBUILD, "OPEN")])));
    assert.equal(projected.get(REBUILD)!.prState, "OPEN", "the rebuild is seen, and open");
    assert.equal(projected.get(OLD)!.merged, false);
    assert.equal(projected.get(OLD)!.rebuiltBy, undefined);
    assert.equal(projected.get(OLD)!.prNumber, undefined);
    // Control: the same plan does credit once that pull request merges.
    assert.equal(projectPlan(plan, deps(gateway([pr(702, REBUILD)]))).get(OLD)!.rebuiltBy, REBUILD);
  });
});

test("a task with its own merged trailer keeps its credit when a rebuild names it", async () => {
  await withPlan({ [REBUILD]: OLD }, (plan, deps) => {
    const own = pr(703, OLD);
    const projected = projectPlan(plan, deps(gateway([own, pr(704, REBUILD)])));
    assert.equal(projected.get(REBUILD)!.merged, true);
    assert.equal(projected.get(OLD)!.source, "trailer");
    assert.equal(projected.get(OLD)!.prNumber, own.number);
    assert.equal(projected.get(OLD)!.rebuiltBy, undefined);
    // Control: without its own trailer the same rebuild is what credits it.
    assert.equal(projectPlan(plan, deps(gateway([pr(704, REBUILD)]))).get(OLD)!.rebuiltBy, REBUILD);
  });
});

test("an operator correction still outranks a rebuild credit", async () => {
  await withPlan({ [REBUILD]: OLD }, (plan, deps) => {
    const github = gateway([pr(705, OLD), pr(706, REBUILD)]);
    const projected = projectPlan(plan, deps(github, { creditOverrideRows: () => [row(OLD, 705)] }));
    assert.equal(projected.get(REBUILD)!.merged, true);
    assert.equal(projected.get(OLD)!.merged, false, "the removed pairing is not replaced by the rebuild's");
    assert.deepEqual(projected.get(OLD)!.creditOverride, { pr: 705, reason: "not built" });
    // A row naming the rebuild's pull request for the replaced task refuses that credit too.
    const refused = projectPlan(plan, deps(gateway([pr(706, REBUILD)]), { creditOverrideRows: () => [row(OLD, 706)] }));
    assert.equal(refused.get(OLD)!.merged, false);
    assert.equal(refused.get(OLD)!.rebuiltBy, undefined);
    // Control: with no override row the same merge does credit it.
    assert.equal(projectPlan(plan, deps(gateway([pr(706, REBUILD)]))).get(OLD)!.rebuiltBy, REBUILD);
  });
});

test("a dark cycle keeps a rebuild credit only while the rebuild still reads merged", async () => {
  await withPlan({ [REBUILD]: OLD }, (plan, deps, dir) => {
    const cache = join(dir, "status.json");
    const credited = projectPlan(plan, deps(gateway([pr(707, REBUILD)])), cache);
    assert.equal(credited.get(OLD)!.rebuiltBy, REBUILD);
    const dark = gateway([], { listMergedHeadBranches: () => null, listOpenHeadBranches: () => null,
      findMergedByTrailer: () => null, readFailed: () => true, readFailureReason: () => "transport" });
    const still = projectPlan(plan, deps(dark), cache).get(OLD)!;
    assert.equal(still.merged, true, "the rebuild's carried merge still credits");
    assert.equal(still.rebuiltBy, REBUILD);
    assert.equal(still.indeterminate, true);
    // The operator removes the rebuild's own credit while GitHub is still dark.
    const lost = projectPlan(plan, deps(dark, { creditOverrideRows: () => [row(REBUILD, 707)] }), cache);
    assert.equal(lost.get(REBUILD)!.merged, false);
    assert.equal(lost.get(OLD)!.merged, false, "the carried rebuild credit does not outlive the rebuild's");
    assert.equal(lost.get(OLD)!.indeterminate, true);
  });
});
