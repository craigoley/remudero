/**
 * W1-T18904: a daemon's two passes judge open pull requests by the plan the daemon already holds for its target. Before,
 * neither pass handed that plan over, so every daemon read the engine checkout's plan and kept it: a daemon for another
 * repository held thousands of tasks it never works on, and found none of its own.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { planFileParseCountsForTests, type Plan, type Task } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { removeGithubReadGap } from "#test/helpers/no-github-read-gap.js";
import { buildOpenPrViews, buildSweepHook, buildSweepLightHook } from "#test/helpers/run-task-test.js";

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id, title: `fixture ${id}`, repo: "product", depends_on: [], type: "implement", verify: "auto", risk: "medium",
  status: "queued", attempts: 0, ...extra,
});
const planOf = (...tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map((t) => [t.id, t])) });
/** Every plan file an own-parse load answered, parsed or reused: 0 more means no plan was read from disk. */
const planFilesRead = (): number => {
  const { parsedBlobs, reusedBlobs } = planFileParseCountsForTests();
  return parsedBlobs + reusedBlobs;
};

const openPr = {
  number: 41, html_url: "https://github.com/o/product/pull/41", state: "open", body: "Remudero-Task: PRODUCT-T1\n",
  updated_at: "2026-12-01T00:00:00Z", auto_merge: null,
  head: { ref: "run-PRODUCT-T1-1789232400000", sha: "c".repeat(40), repo: { full_name: "o/product" } },
};

function stage(t: TestContext) {
  const root = makeTempDir("daemon-held-plan");
  const shim = ghShim([
    { when: "pr close", exit: 0 },
    { when: "required_status_checks", stdout: JSON.stringify({ contexts: ["ci-gate", "remudero-review"] }) },
    { when: "pulls?state=open", stdout: JSON.stringify([openPr]) },
    { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success" }] }) },
    { when: "/status", stdout: JSON.stringify({ statuses: [{ context: "remudero-review", state: "success" }] }) },
    { when: "/files", stdout: JSON.stringify([{ filename: "src/app.ts" }]) },
    { when: "", stdout: "[]" },
  ], { kind: "daemon-held-plan" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  const restoreReadGap = removeGithubReadGap();
  t.after(() => {
    restoreReadGap();
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  });
  const ledgerPath = join(root, "ledger.ndjson");
  return { config: { root, claudeBin: "/bin/true" } as Config, ledgerPath,
    disposed: () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "sweep.disposed" && row.pr_number === openPr.number) };
}

/** PRODUCT-T1 waits for PRODUCT-T2, which has not merged: its open pull request is stale. */
const reordered = planOf(task("PRODUCT-T1", { depends_on: ["PRODUCT-T2"] }), task("PRODUCT-T2"));
const nothingMerged = () => false;

for (const pass of ["full", "light"] as const) {
  test(`W1-T18904: the ${pass} pass judges a product's pull request by the product's plan and reads no other plan`, async (t) => {
    const s = stage(t);
    const readBefore = planFilesRead();
    // The daemon's own call shape: no plan reader, only the accessor of the plan it holds.
    if (pass === "full") {
      await buildSweepHook("o", "product", s.config, s.ledgerPath, "RUN-FULL", planOf(), () => {}, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, nothingMerged, undefined, undefined, () => reordered)();
    } else {
      await buildSweepLightHook("o", "product", s.config, s.ledgerPath, "RUN-LIGHT", planOf(), () => {}, undefined, nothingMerged,
        undefined, () => reordered)();
    }
    const rows = s.disposed();
    assert.equal(rows.length, 1, "the pass judged the pull request once");
    assert.equal(rows[0]!.disposition, "stale");
    assert.match(String(rows[0]!.reason), /PRODUCT-T2/, "the reason names the product's own unmet task");
    // The full pass reads the pull request again before it acts, and that read agrees.
    assert.equal(rows[0]!.acted, pass === "full");
    assert.equal(planFilesRead() - readBefore, 0, "the engine's plan was not read");
  });
}

function views(ledgerPath: string, heldPlan: () => Plan) {
  return buildOpenPrViews("o", "product", ledgerPath, {
    heldPlan, requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [],
    fetch: (args: string[]): unknown => {
      const endpoint = args[1] ?? "";
      if (endpoint.includes("state=open")) return [openPr];
      if (endpoint.includes("/files?")) return [{ filename: "src/app.ts" }];
      if (endpoint.endsWith("/pulls/41")) return { mergeable: true, mergeable_state: "clean" };
      if (endpoint.includes("/check-runs")) return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success" }] };
      if (endpoint.endsWith("/status")) return { statuses: [] };
      throw new Error(`unexpected GitHub read: ${endpoint}`);
    },
  })[0]!;
}

test("W1-T18904: a held plan is asked for on every read, so a withdrawn task is seen at once", (t) => {
  const s = stage(t);
  writeFileSync(s.ledgerPath, "");
  let current = planOf(task("PRODUCT-T1"));
  const held = () => current;
  assert.equal(views(s.ledgerPath, held).taskRetirement, undefined);
  current = planOf(task("PRODUCT-T1", { status: "blocked", retirement: "retired" }));
  assert.equal(views(s.ledgerPath, held).taskRetirement, "retired");
});

test("W1-T18904: a product plan that cannot be read judges nothing, and the engine's plan does not stand in", (t) => {
  const s = stage(t);
  writeFileSync(s.ledgerPath, "");
  const readBefore = planFilesRead();
  const view = views(s.ledgerPath, () => { throw new Error("the product's plan is unreadable"); });
  assert.equal(view.taskId, "PRODUCT-T1", "the pull request is still listed under its own task");
  assert.equal(view.taskRetirement, undefined);
  assert.equal(view.planResequenceIneligible, undefined);
  assert.equal(planFilesRead() - readBefore, 0, "the engine's plan was not read");
});
