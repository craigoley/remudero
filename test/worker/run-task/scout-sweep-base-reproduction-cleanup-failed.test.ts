import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildBaseReproductionProbe } from "#test/helpers/run-task-test.js";

const CLEANUP_FAILED = "sweep.base_reproduction.cleanup_failed";
const execFileAsync = promisify(execFile);
const childProbe = `
  import { buildBaseReproductionProbe } from "#test/helpers/run-task-test.js";
  const [root, repo, sha] = process.argv.slice(1);
  const rows = [];
  let tree;
  const run = buildBaseReproductionProbe({ root }, repo, "unused",
    (step, detail) => rows.push({ step, ...detail }), {
      fresh: true, link: () => "linked", readFile: async () => "contents",
      execute: async (_proof, cwd) => { tree = cwd; return "pass"; },
    });
  const result = await run({ headSha: sha, prNumber: 2 }, ["test/probe.test.ts"], sha);
  console.log(JSON.stringify({ tree, outcome: result[0].outcome, setupError: result.setup_error, rows }));
`;

test("W1-T20039: sweep.base_reproduction.cleanup_failed no longer recurs", async (t) => {
  const repo = gitRepo({ scope: t, kind: "base-probe-shared-repo" });
  const { dir: root } = ownedFixtureDir(t, "base-probe-shared-root");
  const sha = repo.git("rev-parse", "HEAD");
  const fixCheckout = join(root, "fix");
  repo.addWorktree(fixCheckout, "fix");
  const rows: string[] = [];
  let tree: string | undefined;
  let survived = false;
  let child: Promise<{ stdout: string }> | undefined;
  const run = buildBaseReproductionProbe({ root } as Config, repo.dir, "unused", (step) => rows.push(step), {
    fresh: true, link: () => "linked", readFile: async () => "contents",
    execute: async (_proof, cwd) => {
      tree = cwd;
      child = execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", childProbe, root, fixCheckout, sha], {
        cwd: REPO_ROOT, env: { ...process.env, NODE_V8_COVERAGE: "" }, timeout: 30_000,
      });
      await child;
      survived = existsSync(join(cwd, ".git"));
      return "pass";
    },
  });

  const result = await run({ headSha: sha, prNumber: 1 } as OpenPrView, ["test/probe.test.ts"], sha);
  assert.ok(child);
  const other = JSON.parse((await child).stdout);
  assert.equal(other.setupError, undefined);
  assert.equal(other.outcome, "passes");
  assert.deepEqual(other.rows, []);
  assert.equal(result[0]?.outcome, "passes");
  assert.deepEqual(rows, []);
  assert.equal(survived, true, "the fix process left the daemon checkout intact");
  assert.notEqual(tree, other.tree);
  assert.deepEqual(readdirSync(join(root, "worktrees")), []);
  assert.equal(repo.git("worktree", "list", "--porcelain").includes("base-repro-"), false);
});

test("W1-T20039: the symptom is still recorded when its failure occurs", async (t) => {
  const repo = gitRepo({ scope: t, kind: "base-probe-cleanup-failure" });
  const { dir: root } = ownedFixtureDir(t, "base-probe-ledger");
  const sha = repo.git("rev-parse", "HEAD");
  const ledger = join(root, "ledger.ndjson");
  const trees: string[] = [];
  const run = buildBaseReproductionProbe({ root } as Config, repo.dir, ledger,
    (step, detail) => appendLedger(ledger, { step, run_id: "base-probe", task_id: "fixture", ...detail }), {
      fresh: true, link: () => "linked", readFile: async () => "contents",
      execute: async (_proof, cwd) => {
        trees.push(cwd);
        if (trees.length === 1) unlinkSync(join(cwd, ".git"));
        return "pass";
      },
    });

  const result = await run({ headSha: sha, prNumber: 1 } as OpenPrView, ["test/probe.test.ts"], sha);
  assert.equal(result[0]?.outcome, "passes");
  const next = await run({ headSha: sha, prNumber: 2 } as OpenPrView, ["test/probe.test.ts"], sha);
  assert.equal(next[0]?.outcome, "passes");
  assert.notEqual(trees[0], trees[1], "the next probe skips the checkout whose cleanup failed");
  const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, CLEANUP_FAILED);
  assert.equal(rows[0].main_sha, sha);
  assert.equal(rows[0].path, trees[0]);
  assert.match(rows[0].reason, /worktree remove --force/);
});
