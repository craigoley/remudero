import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { buildMainHealthRung, type MainRepairRevertRequest } from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { mainRepairLaneFor, openMainRepairRevertPr, resolveMainRepairRevertConflicts } from "#test/helpers/run-task-test.js";

function conflictedRevert(t: TestContext, edit: (args: SpawnWorkerArgs) => Partial<WorkerResult> | void | Promise<Partial<WorkerResult> | void>, deleted = false) {
  const root = gitRepo({ kind: "t19968-root", scope: t }).dir;
  const origin = gitRepo({ bare: true, kind: "t19968-origin", scope: t });
  const clone = gitRepo({ kind: "t19968-clone", scope: t });
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const repoDir = join(root, "repos", "fixture-repo");
  mkdirSync(join(root, "repos"));
  writeFileSync(join(clone.dir, "settings.txt"), "enabled=false; label=old\n");
  writeFileSync(join(clone.dir, "README.md"), "preserve this file\n");
  clone.git("add", "settings.txt", "README.md");
  clone.git("commit", "-qm", "green");
  const green = clone.git("rev-parse", "HEAD");
  writeFileSync(join(clone.dir, "settings.txt"), "enabled=true; label=old\n");
  clone.git("commit", "-qam", "offending change");
  const offendingSha = clone.git("rev-parse", "HEAD");
  if (deleted) clone.git("rm", "settings.txt");
  else writeFileSync(join(clone.dir, "settings.txt"), "enabled=true; label=new\n");
  clone.git("commit", "-qam", "later independent label change");
  const headSha = clone.git("rev-parse", "HEAD");
  clone.addRemote("origin", origin.dir);
  clone.git("push", "-q", "origin", "main");
  clone.git("fetch", "-q", "origin");
  renameSync(clone.dir, repoDir);
  const config = { root } as Config;
  const request: MainRepairRevertRequest = { branch: "main", headSha, offendingSha, failingChecks: ["ci"], whyFixInsufficient: "fix PR closed without merging" };
  const published: string[][] = [];
  const workers: SpawnWorkerArgs[] = [];
  let settings = "";
  const lane = mainRepairLaneFor("o", "fixture-repo", config, join(root, "ledger.ndjson"), "T19968",
    async () => undefined,
    (...args) => {
      args[6] = ((argv: string[]) => { published.push(argv); return { html_url: "https://github.com/o/fixture-repo/pull/2" }; }) as GhApiFetcher;
      args[8] = () => undefined;
      return openMainRepairRevertPr(...args);
    },
    (cfg, wt, req, paths) => resolveMainRepairRevertConflicts(cfg, wt, req, paths, {
      loadMounts: () => ({}) as never,
      resolveMount: () => ({ model: "fixture", effort: "low", maxTurns: 3, contextBudget: 1000 }),
      renderWorkerSettings: ({ outPath }) => {
        settings = outPath;
        mkdirSync(join(root, "tmp"), { recursive: true });
        writeFileSync(outPath, "{}");
        return outPath;
      },
      spawn: async (args) => {
        workers.push(args);
        return { isError: false, ...(await edit(args) ?? {}) } as WorkerResult;
      },
    }));
  return { root, origin, green, request, workers, published, settings: () => settings,
    open: () => withLiveWritesAllowed(() => lane.openRevertPr(request)) };
}

test("W1-T19968: main.repair.revert_refused no longer recurs", async (t) => {
  const fixture = conflictedRevert(t, (args) => {
    assert.match(readFileSync(join(args.cwd, "settings.txt"), "utf8"), /<<<<<<< HEAD/);
    assert.match(args.prompt, /Offending change:[\s\S]*enabled=true; label=old/);
    assert.match(args.prompt, /Later changes to preserve:[\s\S]*enabled=true; label=new/);
    assert.deepEqual(args.tools, ["Read", "Write", "Edit", "Grep", "Glob"]);
    writeFileSync(join(args.cwd, "settings.txt"), "enabled=false; label=new\n");
  });
  assert.deepEqual(await fixture.open(), { prUrl: "https://github.com/o/fixture-repo/pull/2" });
  const branches = fixture.origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n");
  const branch = branches.find((name) => name.startsWith("run-main-repair-revert-"));
  assert.ok(branch);
  assert.equal(fixture.origin.git("show", `${branch}:settings.txt`), "enabled=false; label=new");
  assert.equal(fixture.origin.git("show", "main:settings.txt"), "enabled=true; label=new");
  assert.equal(fixture.workers.length, 1);
  assert.equal(fixture.published.length, 1);
  assert.equal(existsSync(fixture.settings()), false);
  assert.equal(existsSync(fixture.workers[0]!.cwd), false);
});

test("W1-T19968: the symptom is still recorded when its failure occurs", async (t) => {
  const fixture = conflictedRevert(t, () => ({ isError: true, subtype: "error_max_turns" }));
  const ledgerPath = writeLedger([], { scope: t }).path;
  let clock = Date.now();
  const run = (id: number, sha: string, conclusion: string) => ({ id, name: "ci", head_sha: sha, status: "completed", conclusion });
  const fetch = ((args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha: fixture.request.headSha };
    if (path === `repos/o/r/commits/${fixture.request.offendingSha}`) return { parents: [{ sha: fixture.green }], files: [] };
    if (path.includes("/check-runs?")) return { check_runs: [{ name: "ci", status: "completed", conclusion: "failure" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return { workflow_runs: [run(3, fixture.request.headSha, "failure"), run(2, fixture.request.offendingSha, "failure"), run(1, fixture.green, "success")] };
    const id = /actions\/runs\/(\d+)\/jobs\?/.exec(path)?.[1];
    if (id) return { jobs: [{ id: Number(id) * 100, name: "ci", status: "completed", conclusion: id === "1" ? "success" : "failure" }] };
    throw new Error(`unrouted: ${args.join(" ")}`);
  }) as GhApiFetcher;
  const rung = buildMainHealthRung("o", "r", {
    fetch, ledgerPath, runId: "T19968", log: () => {}, now: () => clock,
    issues: { create: () => "https://github.com/o/r/issues/9", listOpen: () => [], closeWithComment: () => {} },
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: "not ok 7 - settings" }],
    mergeReader: { prMerge: () => undefined, mergeBase: () => fixture.green, prsMergedBetween: () => [] },
    repair: { openFixPr: () => "https://github.com/o/r/pull/1", openRevertPr: fixture.open,
      readPr: () => ({ state: "closed" }), closePr: () => {} },
  });
  for (let pass = 0; pass < 5; pass++) {
    clock += 60_000;
    await rung();
    await new Promise((resolve) => setImmediate(resolve));
  }
  const rows = readLedgerLines(ledgerPath).filter((row) => row.step === "main.repair.revert_refused"); // ledger-read-intent: live
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.offending_sha, fixture.request.offendingSha);
  assert.deepEqual(rows[0]!.conflict_paths, ["settings.txt"]);
  assert.match(String(rows[0]!.reason), /revert conflict worker failed: error_max_turns/);
  assert.equal(fixture.workers.length, 1);
  assert.equal(fixture.published.length, 0);
});

for (const failure of ["unresolved", "outside", "worker-error", "not-started"] as const) {
  test(`W1-T19968: ${failure} conflict resolution is refused without publishing`, async (t) => {
    const fixture = conflictedRevert(t, (args) => {
      if (failure === "unresolved") return;
      writeFileSync(join(args.cwd, "settings.txt"), "enabled=false; label=new\n");
      if (failure === "outside") writeFileSync(join(args.cwd, "README.md"), "out of scope\n");
      if (failure === "worker-error") return { isError: true, subtype: "error_max_turns" };
      if (failure === "not-started") return { notStarted: "fleet-hold" };
    });
    const outcome = await fixture.open();
    assert.ok("refused" in outcome, JSON.stringify(outcome));
    assert.match(outcome.refused, /conflict resolution failed/);
    assert.deepEqual(outcome.conflictPaths, ["settings.txt"]);
    assert.equal(fixture.published.length, 0);
    assert.equal(existsSync(fixture.settings()), false);
    assert.equal(existsSync(fixture.workers[0]!.cwd), false);
  });
}


test("W1-T19968: structural conflicts without text markers remain refused", async (t) => {
  const fixture = conflictedRevert(t, () => assert.fail("a structural conflict cannot be resolved by clearing text markers"), true);
  const outcome = await fixture.open();
  assert.ok("refused" in outcome, JSON.stringify(outcome));
  assert.match(outcome.refused, /non-text or structural revert conflicts require manual resolution/);
  assert.deepEqual(outcome.conflictPaths, ["settings.txt"]);
  assert.equal(fixture.workers.length, 0);
  assert.equal(fixture.published.length, 0);
});
