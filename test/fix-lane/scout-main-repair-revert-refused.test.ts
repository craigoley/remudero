import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { buildMainHealthRung, type MainRepairRevertRequest } from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { mainRepairLaneFor, openMainRepairRevertPr } from "#test/helpers/run-task-test.js";

function conflictedRevert(t: TestContext) {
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
  writeFileSync(join(clone.dir, "settings.txt"), "enabled=true; label=new\n");
  clone.git("commit", "-qam", "later independent label change");
  const headSha = clone.git("rev-parse", "HEAD");
  clone.addRemote("origin", origin.dir);
  clone.git("push", "-q", "origin", "main");
  clone.git("fetch", "-q", "origin");
  renameSync(clone.dir, repoDir);
  const config = { root } as Config;
  const request: MainRepairRevertRequest = { branch: "main", headSha, offendingSha, failingChecks: ["ci"], whyFixInsufficient: "fix PR closed without merging" };
  const published: string[][] = [];
  const lane = mainRepairLaneFor("o", "fixture-repo", config, join(root, "ledger.ndjson"), "T19968",
    async () => undefined,
    (...args) => {
      args[6] = ((argv: string[]) => { published.push(argv); return { html_url: "https://github.com/o/fixture-repo/pull/2" }; }) as GhApiFetcher;
      args[8] = () => undefined;
      return openMainRepairRevertPr(...args);
    });
  return { green, request, published,
    open: () => withLiveWritesAllowed(() => lane.openRevertPr(request)) };
}

test("W1-T19968: the symptom is still recorded when its failure occurs", async (t) => {
  const fixture = conflictedRevert(t);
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
  assert.match(String(rows[0]!.reason), /git revert of .* did not apply cleanly on origin\/main/);
  assert.equal(fixture.published.length, 0);
});
