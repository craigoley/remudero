/**
 * W1-T18595: the ops instance repairs its own plan pull requests in a worktree of its checkout, which holds no plan
 * checks. The round read "scripts/lint-plan-precheck.mjs is absent from the tree" and refused a finished repair. Its
 * checks now take the public code root, as the same instance's landings do.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { Task } from "#src/lib/plan.js";
import { planPrPreflightAtCommitAsync, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { buildSweepEffects, type BuildSweepEffectsDeps, type OpenPrView } from "#src/lib/sweep.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OWNER = "acme";
const PUBLIC = "remudero";
const PATH = "plan/tasks.d/W1-T900-fixture.yaml";
const ABSENT = "scripts/lint-plan-precheck.mjs is absent from the tree";
const BODY = `Acceptance:\n- the record is filed | grep: W1-T900 in ${PATH}\n`;
const GREEN = async () => ({ status: 0, output: "fixture check passed" });

/** One plan round of `repo`, with the real preflight and a public checkout whose plan lint answers `lintExit`. */
async function round(t: TestContext, o: { repo: string; planRepos: string[]; publicIsCheckout?: boolean; lintExit?: number }) {
  const { dir: root } = ownedFixtureDir(t, "ops-plan-round");
  mkdirSync(join(root, "state", "inflight"), { recursive: true });
  const lint = `console.log("W1-T900: fixture lint ran"); process.exit(${o.lintExit ?? 0});\n`;
  const publicDir = join(root, PUBLIC);
  const runner = [".remudero/mounts.yaml", "settings/worker.json"].map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]);
  originWithClone(publicDir, { scope: t, seed: { ...Object.fromEntries(runner), "scripts/fixture-lint.mjs": lint, "plan/tasks.yaml": "[]\n",
    "package.json": JSON.stringify({ scripts: { "lint-plan:fast": "node scripts/fixture-lint.mjs --base origin/main" } }) } });
  if (o.publicIsCheckout === false) rmSync(join(publicDir, ".git"), { recursive: true, force: true });
  const { clone } = originWithClone(join(root, "repos", o.repo), { scope: t, seed: { [PATH]: "- id: W1-T900\n" } });
  const tree = clone.addWorktree(join(root, "round"), "plan-round-fixture", "origin/main");
  const head = tree.git("rev-parse", "HEAD").trim();
  const pr = { prNumber: 7, prUrl: `https://github.com/${OWNER}/${o.repo}/pull/7`, headSha: head, headRefName: "run-TRIAGE-1797939807006",
    changedFiles: [PATH], ciFailures: [], priorStrikes: 0, body: BODY } as unknown as OpenPrView;
  let verdict: PlanPrPreflightResult | undefined;
  const deps = {
    owner: OWNER, repo: o.repo, localRepoName: PUBLIC, repoRoot: publicDir, config: { root } as Config,
    ledgerPath: join(root, "state", "ledger.ndjson"), runId: "ops-plan-round", log: () => {},
    plan: { tasks: o.planRepos.map((repo, i) => ({ id: `X-T${i + 1}`, repo }) as Task), byId: new Map() },
    dispatchFixPreflightStandDownImpl: async () => false,
    ghJsonImpl: () => ({ head: { ref: pr.headRefName, sha: head }, user: { login: "remudero-fleet[bot]" }, title: "chore(plan): file task", body: BODY }),
    fetchPrDiffFilesImpl: async () => [PATH],
    fixRungTaskForImpl: () => ({ task: { id: "PR-7", title: "file task", risk: "high", acceptance: [], files: [PATH] }, synthetic: true }),
    fixBranchClaimKeyImpl: () => "ops-plan-round", materializePlanRoundWorktreeImpl: () => ({ worktreePath: tree.dir }),
    restRollupForImpl: async () => [], fetchCiFailuresImpl: async () => [], worktreeRemoveImpl: () => {},
    planPrPreflightImpl: (cwd: string, sha: string, meta: Parameters<typeof planPrPreflightAtCommitAsync>[2]) =>
      planPrPreflightAtCommitAsync(cwd, sha, meta, { taskIdExistence: GREEN, shardCensus: GREEN, checkProof: async () => 0,
        destinationStateDir: () => undefined }),
    runPlanScopedFixRoundImpl: async (input: { worktreePath: string; deps: { preflight: NonNullable<BuildSweepEffectsDeps["planPrPreflightImpl"]> } }) => {
      verdict = await input.deps.preflight(input.worktreePath, head, { title: "chore(plan): file task", body: BODY });
      return { outcome: "refused", reason: "fixture" };
    },
  } as unknown as BuildSweepEffectsDeps;
  const result = await withLiveWritesAllowed(() => buildSweepEffects(deps).dispatchPlanGateRound!(pr));
  assert.ok(verdict, result.reason);
  return verdict;
}

test("W1-T18595: a plan round on the ops instance runs the public plan checks instead of calling them absent", async (t) => {
  const passed = await round(t, { repo: "remudero-ops", planRepos: ["remudero-ops", PUBLIC] });
  assert.deepEqual([passed.ok, passed.failures, passed.unreadable], [true, [], []]);
  const failed = await round(t, { repo: "remudero-ops", planRepos: [PUBLIC], lintExit: 1 });
  assert.equal(failed.ok, false, "a record the public lint refuses still refuses the round");
  assert.equal(failed.failures[0]?.check, "lint-plan");
});

test("W1-T18595: a product instance's plan round never takes the public checkout", async (t) => {
  const product = await round(t, { repo: "remudero-console", planRepos: ["remudero-console"] });
  assert.match(product.unreadable.map((f) => f.firstLine).join("\n"), new RegExp(ABSENT.replaceAll(".", "\\.")));
  const noCheckout = await round(t, { repo: "remudero-ops", planRepos: [PUBLIC], publicIsCheckout: false });
  assert.match(noCheckout.unreadable.map((f) => f.firstLine).join("\n"), new RegExp(ABSENT.replaceAll(".", "\\.")));
});
