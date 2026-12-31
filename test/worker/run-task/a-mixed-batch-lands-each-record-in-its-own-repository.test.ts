import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { runMachineFilingJudge, type MachineJudgePorts } from "#src/lib/machine-filing-judge.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { probeProofSandbox } from "#src/lib/review.js";
import { DEFAULT_RISK_POLICY } from "#src/lib/risk-judge.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { productionMachineFilingJudgePorts } from "#test/helpers/run-task-machine-judge-ports-seam.js";

const PUBLIC = "acme/remudero", OPS = "fixture-private/ops-catalog";
const PUBLIC_ID = "W1-T968601", OPS_ID = "W1-T968602";
const PUBLIC_PATH = `plan/tasks.d/${PUBLIC_ID}.yaml`, OPS_PATH = `plan/tasks.d/${OPS_ID}.yaml`;
const FILE = "docs/ci-friction-remedies.md";
const record = (id: string): string => [
  `- id: ${id}`, `  title: record the remedy for ${id}`, "  repo: remudero", "  depends_on: []", "  type: implement",
  ...machineShardHeaderLines([FILE]), `  origin: ci-friction:${id}`,
  "  files:", `    - ${FILE}`, "  acceptance:", `    - claim: the remedy for ${id} is recorded`,
  `      proof: "grep: ${id} in ${FILE}"`, "",
].join("\n");

/** W1-T11763: a host whose proof sandbox cannot start holds a landing in a repository that has no plan lint, as these are. */
const sandbox = probeProofSandbox();
const skip = sandbox.mode === "bwrap" ? false : `this host holds these landings: ${sandbox.reason}`;

type PullRequest = { repository: string; url: string; branch: string; sha: string; paths: string[]; merged: boolean };
const heads = (origin: GitRepo) => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").sort();
const commitsSince = (origin: GitRepo, base: string) => origin.git("rev-list", "--all", "--not", base).split("\n").filter(Boolean);

function mixedBatch(t: TestContext, named: boolean) {
  const root = ownedFixtureDir(t, "w1-t18611-mixed-batch").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  const pub = originWithClone(join(root, "public"), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [PUBLIC_PATH]: record(PUBLIC_ID), [FILE]: "Recorded remedies.\n",
  } });
  const ops = originWithClone(join(root, "repos", "ops-catalog"), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [OPS_PATH]: record(OPS_ID),
  } });
  for (const clone of [pub.clone, ops.clone]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  if (named) writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: ["task"] }));
  const bases = { public: pub.origin.git("rev-parse", "main"), ops: ops.origin.git("rev-parse", "main") };
  const pullRequests: PullRequest[] = [];
  const judged: string[] = [];
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const ports = productionMachineFilingJudgePorts({
    repoRoot: pub.clone.dir, stateDir, worktreesRoot: join(root, "worktrees"), owner: "acme", repo: "remudero",
    clock: fixedClock(1791000000000), mainFailures: () => [],
    log: (step, extra) => { rows.push({ step, extra }); },
    opsSnapshot: (): OpsCatalogSnapshot => {
      const loaded = loadPlanFromYaml(ops.origin.git("show", `main:${OPS_PATH}`), "fixture");
      const tasks = loaded.tasks.map(task => ({ ...task, sourcePath: `tasks.d/${task.id}.yaml` }));
      return { outcome: "ok", plan: { tasks, byId: new Map(tasks.map(task => [task.id, task])) },
        counts: { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 } };
    },
    fetcher: args => {
      if (args[1] === "--method") {
        assert.deepEqual(args.slice(0, 3), ["api", "--method", "POST"]);
        const at = /^repos\/([^/]+\/[^/]+)\/pulls$/.exec(args[3]!);
        assert.ok(at, "the production workspace opens a repository pull request");
        const repository = at[1]!;
        assert.ok(repository === PUBLIC || repository === OPS);
        const origin = repository === PUBLIC ? pub.origin : ops.origin;
        const branch = args.find(arg => arg.startsWith("head="))!.slice("head=".length);
        const sha = origin.git("rev-parse", branch);
        const paths = origin.git("diff", "--name-only", `main...${sha}`).split("\n").filter(Boolean);
        const number = pullRequests.length + 1;
        const url = `https://github.com/${repository}/pull/${number}`;
        pullRequests.push({ repository, url, branch, sha, paths, merged: false });
        return { html_url: url, number };
      }
      assert.equal(args[0], "api");
      const pr = pullRequests.find(pr => args[1] === pr.url.replace("https://github.com/", "repos/").replace("/pull/", "/pulls/"));
      assert.ok(pr, `unexpected GitHub read: ${args.join(" ")}`);
      return { merged: pr.merged, state: pr.merged ? "closed" : "open" };
    },
  });
  const runPorts: MachineJudgePorts = {
    ...ports, isMerged: () => false, riskPolicy: () => DEFAULT_RISK_POLICY,
    riskJudge: async input => {
      judged.push(input.planContext.taskId!);
      return { verdict: "low", confidence: 0.99, reasons: ["a docs remedy"] };
    },
  };
  return {
    pub, ops, ports, bases, pullRequests, judged,
    run: () => withLiveWritesAllowed(() => runMachineFilingJudge(runPorts)),
    merge(pr: PullRequest) {
      const target = pr.repository === PUBLIC ? pub : ops;
      target.origin.git("update-ref", "refs/heads/main", pr.sha);
      target.clone.git("fetch", "--quiet", "origin");
      pr.merged = true;
    },
    diagnostics: () => JSON.stringify(rows),
  };
}

function assertPublicLanding(fx: ReturnType<typeof mixedBatch>, url: string | undefined) {
  const publicPrs = fx.pullRequests.filter(pr => pr.repository === PUBLIC);
  assert.equal(publicPrs.length, 1, fx.diagnostics());
  const pr = publicPrs[0]!;
  assert.equal(url, pr.url);
  assert.deepEqual(pr.paths, [PUBLIC_PATH], "the public pull request contains only the public record");
  assert.deepEqual(commitsSince(fx.pub.origin, fx.bases.public), [pr.sha], "one commit reaches the public origin");
  assert.match(fx.pub.origin.git("show", `${pr.sha}:${PUBLIC_PATH}`), /^ {2}verify: auto$/m);
  assert.deepEqual(heads(fx.pub.origin), ["main", pr.branch].sort());
  assert.equal(fx.pub.origin.git("ls-tree", "-r", "--name-only", pr.sha, "--", OPS_PATH), "");
  return pr;
}

test("W1-T18611 criterion 2: a mixed batch lands its public record as one public pull request", { skip }, async t => {
  const fx = mixedBatch(t, true);
  const plan = await fx.ports.plan();
  assert.deepEqual(plan.tasks.map(task => task.id).sort(), [PUBLIC_ID, OPS_ID].sort());
  const report = await fx.run();
  assert.deepEqual(fx.judged.sort(), [PUBLIC_ID, OPS_ID].sort(), "both members of the batch are judged");
  assert.deepEqual(report.proceeded, [PUBLIC_ID], fx.diagnostics());
  assertPublicLanding(fx, report.prUrl);
  assert.equal(fx.pullRequests.length, 1);
  assert.deepEqual(commitsSince(fx.ops.origin, fx.bases.ops), []);
  assert.deepEqual(heads(fx.ops.origin), ["main"], "the ops ruling waits for its own landing");
});

test("W1-T18611 criterion 3: with a named destination the ops record lands only in the ops repository", { skip }, async t => {
  const fx = mixedBatch(t, true);
  const first = await fx.run();
  const publicPr = assertPublicLanding(fx, first.prUrl);
  fx.merge(publicPr);
  const second = await fx.run();
  assert.deepEqual(second.proceeded, [OPS_ID], fx.diagnostics());
  assert.deepEqual(fx.judged.sort(), [PUBLIC_ID, OPS_ID].sort(), "the saved ops ruling is reused");
  assert.deepEqual(fx.pullRequests.map(pr => pr.repository), [PUBLIC, OPS]);
  const opsPr = fx.pullRequests[1]!;
  assert.equal(second.prUrl, opsPr.url);
  assert.deepEqual(opsPr.paths, [OPS_PATH], "the ops pull request contains only the ops record");
  assert.deepEqual(commitsSince(fx.ops.origin, fx.bases.ops), [opsPr.sha]);
  assert.deepEqual(heads(fx.ops.origin), ["main", opsPr.branch].sort());
  assert.match(fx.ops.origin.git("show", `${opsPr.sha}:${OPS_PATH}`), /^ {2}verify: auto$/m);
  assert.equal(fx.ops.origin.git("ls-tree", "-r", "--name-only", opsPr.sha, "--", PUBLIC_PATH), "");
  assertPublicLanding(fx, first.prUrl);
});

test("W1-T18611 criterion 4: without a named destination the ops record is held and the ops origin is not written", { skip }, async t => {
  const fx = mixedBatch(t, false);
  const plan = await fx.ports.plan();
  assert.deepEqual(plan.tasks.map(task => task.id).sort(), [PUBLIC_ID, OPS_ID].sort());
  const first = await fx.run();
  assert.deepEqual(first.proceeded, [PUBLIC_ID], fx.diagnostics());
  assert.equal(first.opsHeld, 1);
  fx.merge(assertPublicLanding(fx, first.prUrl));
  const second = await fx.run();
  assert.equal(second.opsHeld, 1);
  assert.deepEqual(second.proceeded, []);
  assert.deepEqual(fx.judged, [PUBLIC_ID], "the held member never reaches the risk judge");
  assert.deepEqual(fx.pullRequests.map(pr => pr.repository), [PUBLIC]);
  assert.deepEqual(commitsSince(fx.ops.origin, fx.bases.ops), [], "no commit is written to the ops origin");
  assert.equal(fx.ops.origin.git("rev-parse", "main"), fx.bases.ops);
  assert.deepEqual(heads(fx.ops.origin), ["main"]);
  assert.equal(fx.ops.origin.git("show", `main:${OPS_PATH}`), record(OPS_ID).trimEnd());
});
