import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { postReviewStatusGuarded, registerReviewerCheckout } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const url = "https://github.com/craigoley/remudero/pull/14997";
const body = "## Acceptance\n- the architecture check passes | unit test: architecture check passes\n";
const bins = ["tsx", "depcruise", "tsc", "commitlint"];
const host = {
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  reviewWorkerLockId: (id: string) => id, liveWorkerRunIds: new Set<string>(),
} as unknown as ReviewCommandHost;

function fixture(t: TestContext, installed: "partial" | "complete" | "fresh", resultingBins = bins) {
  const root = mkdtempSync(join(tmpdir(), "rmd-t14997-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, "head");
  const shared = join(root, "shared");
  const modules = join(worktree, "node_modules");
  mkdirSync(join(root, "state"));
  mkdirSync(join(worktree, "tools"), { recursive: true });
  const manifest = { name: "fixture", workspaces: ["tools"] };
  const tools = { name: "tsx", version: "1.0.0", bin: Object.fromEntries(resultingBins.map(bin => [bin, "package.json"])) };
  writeFileSync(join(worktree, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(worktree, ".npmrc"), `cache=${join(root, "npm-cache")}\n`);
  writeFileSync(join(worktree, "tools", "package.json"), JSON.stringify(tools));
  writeFileSync(join(worktree, "package-lock.json"), JSON.stringify({ name: manifest.name, lockfileVersion: 3,
    packages: { "": manifest, tools, "node_modules/tsx": { resolved: "tools", link: true } } }));
  if (installed !== "fresh") {
    mkdirSync(join(shared, ".bin"), { recursive: true });
    mkdirSync(join(shared, "tsx"));
    writeFileSync(join(shared, "tsx/package.json"), "{}");
    for (const bin of bins.filter(bin => installed === "complete" || bin !== "depcruise")) {
      writeFileSync(join(shared, ".bin", bin), "", { mode: 0o755 });
    }
    symlinkSync(shared, modules, "dir");
  }
  const deps: ReviewCommandDeps = {
    resolveOwnerRepo: () => ({ owner: "craigoley", repo: "remudero" }),
    fetchView: () => ({ headRefOid: head, headRefName: "codex/t14997", number: 14997, url, body }),
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: async () => ({ posted: true }),
    materialize: () => {
      registerReviewerCheckout(worktree);
      return { worktreePath: worktree };
    },
    withMaterialized: async (path, _repo, run) => {
      try { return await run(); }
      finally { if (path) rmSync(path, { recursive: true, force: true }); }
    },
    buildBaseProof: () => ({ baseCheckoutDir: undefined, addedTestFiles: new Set(), baseUnreadablePaths: new Set(), baseIsCheckout: false }),
  };
  const rows = () => readLedgerLines(join(root, "state", "ledger.ndjson"));
  const repairs = () => rows().filter(row => row.step === "review.worktree_reinstalled");
  const review = (overrides: ReviewCommandDeps) => reviewCommand(host, "codex/t14997", [], { ...deps, ...overrides });
  const pass = { headSha: head, state: "success", criteria: [], summary: "proof passed", testTheater: false,
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "not_attempted" } as const;
  return { review, repairs, pass, worktree, modules, shared };
}

test("W1-T14997 criterion 1: a partly installed review worktree is reinstalled before its proofs run", async (t) => {
  const fx = fixture(t, "partial");
  let proofRuns = 0;
  const code = await fx.review({ runReview: async ({ headCheckoutDir }) => {
    proofRuns++;
    assert.equal(headCheckoutDir, fx.worktree);
    assert.deepEqual(fx.repairs().map(row => row.missing), [[".bin/depcruise"]]);
    assert.ok(existsSync(join(fx.modules, ".bin/depcruise")));
    assert.ok(!existsSync(join(fx.shared, ".bin/depcruise")));
    return { ...fx.pass, criteria: [] };
  } });
  assert.equal(code, 0);
  assert.equal(proofRuns, 1);
});

test("W1-T14997 criterion 2: an install that stays incomplete names what is missing", async (t) => {
  for (const invalidLockfile of [false, true]) {
    const fx = fixture(t, "partial", ["tsx", "tsc", "commitlint"]);
    if (invalidLockfile) writeFileSync(join(fx.worktree, "package-lock.json"), "{}");
    const statuses: Array<{ state: string; description?: string }> = [];
    const code = await fx.review({
      runReview: async () => assert.fail("an incomplete checkout must not run proofs"),
      postStatus: (options) => postReviewStatusGuarded({ ...options,
        fetchLifecycle: async () => ({ closed: false, merged: false }),
        post: async (status) => { statuses.push(status); },
      }),
    });
    assert.equal(code, 2);
    assert.deepEqual(fx.repairs().map(row => row.missing), [[".bin/depcruise"]]);
    assert.deepEqual(fx.repairs().map(row => typeof row.error), [invalidLockfile ? "string" : "undefined"]);
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0]?.state, "pending");
    assert.match(statuses[0]?.description ?? "", /missing .*\.bin\/depcruise/);
    if (invalidLockfile) {
      for (const bin of bins) assert.ok(statuses[0]?.description?.includes(`.bin/${bin}`));
    }
    assert.ok(!existsSync(fx.worktree));
  }
});

test("W1-T14997 criterion 3: a complete install is not reinstalled", async (t) => {
  const originalSeedRoot = process.env.RMD_DEPENDENCY_SEED_ROOT;
  process.env.RMD_DEPENDENCY_SEED_ROOT = "";
  t.after(() => {
    if (originalSeedRoot === undefined) delete process.env.RMD_DEPENDENCY_SEED_ROOT;
    else process.env.RMD_DEPENDENCY_SEED_ROOT = originalSeedRoot;
  });
  for (const installed of ["complete", "fresh"] as const) {
    const fx = fixture(t, installed);
    let proofRuns = 0;
    const code = await fx.review({ runReview: async () => {
      proofRuns++;
      assert.ok(existsSync(join(fx.modules, ".bin/depcruise")), "proofs see a complete install");
      assert.deepEqual(fx.repairs(), []);
      if (installed === "complete") assert.equal(readlinkSync(fx.modules), fx.shared);
      return { ...fx.pass, criteria: [] };
    } });
    assert.equal(code, 0);
    assert.equal(proofRuns, 1);
  }
});
