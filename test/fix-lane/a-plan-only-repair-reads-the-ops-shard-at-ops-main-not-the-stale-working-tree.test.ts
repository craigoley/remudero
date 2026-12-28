import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { defaultGitCapture } from "#src/lib/git-push.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { buildSweepEffects, PLAN_REPAIR_DISPATCH_STEP, type BuildSweepEffectsDeps,
  type OpenPrView, type ProofDiscriminationEvidence } from "#src/lib/sweep.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildFixturePlanPrBody } from "#test/helpers/plan-pr-body-fixture.js";

const TASK = "W1-T900136";
const SHARD = `plan/tasks.d/${TASK}-fixture.yaml`;
const MONOLITH = "plan/tasks.yaml";
const OPS = "fixture/ops";
const PROOF = "unit test: missing fixture";
const EVIDENCE: ProofDiscriminationEvidence = {
  proofs: [{ claim: "fixture behavior", proof: PROOF, proofExec: "not_executable" }],
};
const PR = { taskId: TASK, prNumber: 12, prUrl: "https://github.com/fixture/remudero/pull/12", headSha: "head" } as OpenPrView;

const record = (title: string, proof = PROOF) => `- id: ${TASK}
  title: ${title}
  repo: remudero
  depends_on: []
  type: implement
  risk: low
  verify: auto
  status: queued
  attempts: 0
  acceptance:
    - claim: fixture behavior
      proof: "${proof}"
`;

// The catalog response can be pinned before the independent checkout fetch.
function catalogApi() {
  const text = record("catalog snapshot");
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  const commit = "1".repeat(40), rootTree = "2".repeat(40), planTree = "3".repeat(40);
  const base = `repos/${OPS}`;
  const responses = new Map<string, unknown>([
    [base, { id: 12, full_name: OPS, default_branch: "main" }],
    [`${base}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${base}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } }],
    [`${base}/git/trees/${rootTree}`, { sha: rootTree, truncated: false,
      tree: [{ path: "plan", sha: planTree, type: "tree", mode: "040000" }] }],
    [`${base}/git/trees/${planTree}`, { sha: planTree, truncated: false,
      tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }],
    [`${base}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(text),
      content: Buffer.from(text).toString("base64") }],
  ]);
  return async (args: string[]) => {
    const response = responses.get(args[1]!);
    assert.ok(response, `unexpected catalog request: ${args.join(" ")}`);
    return response;
  };
}

function putFile(dir: string, path: string, text: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function fixture(t: TestContext, catalog: "ops" | "public", seed: Record<string, string> = {}) {
  const root = ownedFixtureDir(t, "ops-plan-repair").dir;
  const publicDir = join(root, "repos", "remudero");
  const repoDir = catalog === "ops" ? join(root, "repos", "ops") : publicDir;
  mkdirSync(join(root, "repos"));
  const { origin, clone } = originWithClone(repoDir, { scope: t, seed });
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  clone.git("config", "commit.gpgsign", "false");
  const writer = gitRepo({ scope: t, cloneFrom: origin.dir });
  const publish = (files: Record<string, string | null>) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) writer.git("rm", "--quiet", path);
      else putFile(writer.dir, path, text);
    }
    writer.git("add", "-A");
    writer.git("commit", "--quiet", "-m", "advance fixture main");
    writer.git("push", "--quiet", "origin", "main");
    return writer.git("rev-parse", "HEAD");
  };
  if (catalog === "ops") {
    putFile(root, "state/plan-destination.json", JSON.stringify({ repository: OPS, kinds: [] }));
  }
  const rows: Array<Record<string, unknown>> = [];
  const worktrees: Array<{ base: string | undefined; parent: string }> = [];
  const drafts = new Map<string, string>();
  const deps: BuildSweepEffectsDeps = {
    owner: "fixture", repo: "remudero", repoRoot: publicDir,
    config: { root, claudeBin: "/bin/true" } as BuildSweepEffectsDeps["config"],
    ledgerPath: join(root, "state", "ledger.ndjson"), runId: "fixture-sweep",
    plan: mergePlanBlobs([{ label: "fixture.yaml", text: catalog === "ops" ? "[]" : record("public catalog") }]),
    readJsonImpl: catalogApi(),
    ciGateRequired: [],
    log: (step, row) => { if (step === PLAN_REPAIR_DISPATCH_STEP) rows.push(row ?? {}); },
    ghJsonImpl: args => args.includes("POST") ? { html_url: `${PR.prUrl}0`, number: 120 } : [],
    worktreeAddImpl: (dir, path, branch, base) => {
      assert.equal(dir, repoDir);
      const worktree = clone.addWorktree(path, branch, base);
      worktrees.push({ base, parent: worktree.git("rev-parse", "HEAD") });
    },
    worktreeRemoveImpl: (_dir, path) => { clone.git("worktree", "remove", path); },
    gitPushRunBranchImpl: () => {},
    buildPlanPrBodyImpl: buildFixturePlanPrBody,
    planPrPreflightImpl: path => {
      for (const file of [SHARD, MONOLITH]) {
        if (existsSync(join(path, file))) drafts.set(file, readFileSync(join(path, file), "utf8"));
      }
      return { ok: true, failures: [], unreadable: [] };
    },
  };
  const repair = () => withLiveWritesAllowed(() => buildSweepEffects(deps).dispatchPlanOnlyRepair!(PR, EVIDENCE));
  return { clone, publish, deps, drafts, repair, rows, worktrees };
}

test("dispatchPlanOnlyRepair flags an ops shard that exists only at ops main", async t => {
  const f = fixture(t, "ops");
  const main = f.publish({ [SHARD]: record("ops main only") });
  assert.equal(existsSync(join(f.clone.dir, SHARD)), false);
  assert.equal(await f.repair(), true);
  assert.equal(f.rows[0]?.outcome, "dispatched");
  assert.equal(f.rows[0]?.shard_path, SHARD);
  assert.match(f.drafts.get(SHARD)!, /title: ops main only/);
  assert.match(f.drafts.get(SHARD)!, /sweep-flagged proof/);
  assert.equal(f.worktrees[0]?.base, main);
});

test("dispatchPlanOnlyRepair cuts the ops repair worktree at the commit it read the shard from", async t => {
  const f = fixture(t, "ops");
  const readCommit = f.publish({ [MONOLITH]: record("ops main at lookup") });
  let laterCommit: string | undefined;
  const ghJson = f.deps.ghJsonImpl!;
  f.deps.ghJsonImpl = args => {
    if (!args.includes("POST")) {
      laterCommit = f.publish({ [MONOLITH]: record("ops main after lookup") });
      f.clone.git("fetch", "--quiet", "origin");
    }
    return ghJson(args);
  };
  assert.equal(await f.repair(), true);
  assert.ok(laterCommit && laterCommit !== readCommit);
  assert.equal(f.clone.git("rev-parse", "origin/main"), laterCommit);
  assert.deepEqual(f.worktrees, [{ base: readCommit, parent: readCommit }]);
  assert.equal(f.rows[0]?.outcome, "dispatched");
  assert.match(f.drafts.get(MONOLITH)!, /title: ops main at lookup/);
  assert.match(f.drafts.get(MONOLITH)!, /sweep-flagged proof/);
});

test("dispatchPlanOnlyRepair reports no_shard for an ops record only the stale working tree holds", async t => {
  const f = fixture(t, "ops", { [SHARD]: record("stale checkout") });
  const readCommit = f.publish({ [SHARD]: null });
  let laterCommit: string | undefined;
  f.deps.planRepairGitImpl = (file, args) => {
    const output = defaultGitCapture(file, [...args]);
    if (args[2] === "ls-tree" && args[4] === readCommit && args.at(-1) === "plan/tasks.d/") {
      laterCommit = f.publish({ [MONOLITH]: record("added after lookup began") });
      f.clone.git("fetch", "--quiet", "origin");
    }
    return output;
  };
  assert.equal(await f.repair(), true);
  assert.ok(laterCommit && laterCommit !== readCommit);
  assert.equal(f.clone.git("rev-parse", "origin/main"), laterCommit);
  assert.match(readFileSync(join(f.clone.dir, SHARD), "utf8"), /title: stale checkout/);
  assert.equal(f.rows[0]?.outcome, "no_shard");
  assert.deepEqual(f.worktrees, []);
});

test("dispatchPlanOnlyRepair cuts no worktree when the ops main cannot be read", async t => {
  for (const operation of ["fetch", "show"]) {
    await t.test(operation, async subtest => {
      const f = fixture(subtest, "ops", { [SHARD]: record("ops fixture") });
      f.deps.planRepairGitImpl = (file, args) => {
        if (args[2] === operation) throw new Error(`fixture ${operation} failed`);
        return defaultGitCapture(file, [...args]);
      };
      assert.equal(await f.repair(), true);
      assert.equal(f.rows[0]?.outcome, "lookup_unreadable");
      assert.equal(f.rows[0]?.code, "ops-shard-unreadable");
      assert.match(String(f.rows[0]?.error), new RegExp(`fixture ${operation} failed`));
      assert.deepEqual(f.worktrees, []);
    });
  }
});

test("invariant:public-repair-unchanged — a public task's plan-only repair reads its shard from the public working tree and cuts from origin/main exactly as before", async t => {
  const f = fixture(t, "public", { [SHARD]: record("public main") });
  f.publish({ [SHARD]: record("public latest main") });
  putFile(f.clone.dir, SHARD, record("public working tree"));
  assert.equal(await f.repair(), true);
  assert.equal(f.rows[0]?.outcome, "dispatched");
  assert.deepEqual(f.worktrees, [{ base: "origin/main", parent: f.clone.git("rev-parse", "origin/main") }]);
  assert.match(f.drafts.get(SHARD)!, /title: public working tree/);
  assert.match(f.drafts.get(SHARD)!, /sweep-flagged proof/);
});

test("invariant:public-no-shard-unchanged — a public task with neither a shard nor a monolith entry still reports no_shard", async t => {
  const f = fixture(t, "public", { [MONOLITH]: "[]\n" });
  assert.equal(await f.repair(), true);
  assert.equal(f.rows[0]?.outcome, "no_shard");
  assert.deepEqual(f.worktrees, []);
});

test("invariant:repair-outcomes-unchanged — a text_drift repair still reports text_drift and returns true", async t => {
  const f = fixture(t, "public", { [SHARD]: record("proof moved", "unit test: renamed fixture") });
  assert.equal(await f.repair(), true);
  assert.equal(f.rows[0]?.outcome, "text_drift");
  assert.deepEqual(f.worktrees, []);
});
