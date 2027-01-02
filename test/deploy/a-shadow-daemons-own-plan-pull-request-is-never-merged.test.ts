import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { armAutoMergeDetailed, armAutoMergeDetailedAsync, realArmDeps, realArmDepsAsync } from "#src/lib/arm-auto-merge.js";
import type { loadConfig } from "#src/lib/config.js";
import { runningInstanceMode } from "#src/lib/instance-mode.js";
import { parseInstanceRegistry } from "#src/lib/instance-registry.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { INSTANCE_REGISTRY_FIXTURE, writeRegistryFixtures } from "#test/helpers/registry-fixtures.js";

// W1-T18118. Word Isles #181: a daemon in shadow merged its own plan pull request. The arm looked for the registry in the
// daemon's state folder, which holds none, and a plan run's --repo-root is the product's checkout, which holds none either.
// These fixtures use the host's real layout: <state>/ has no registry, <state>/daemon-install/ is core's checkout and has it.

const REPO = "acme/word-game";
const PR_URL = `https://github.com/${REPO}/pull/181`;
const TASK_ID = "PLAN-expand";

const registry = (mode: string, repo = REPO) => ["instances:", "  game:", `    github_repo: ${repo}`, `    mode: ${mode}`, ""].join("\n");

function putRegistry(tree: string, body: string): string {
  mkdirSync(join(tree, ".remudero"), { recursive: true });
  writeFileSync(join(tree, ".remudero", "daemon-instances.yaml"), body);
  return tree;
}

/** `state` is config.root; `ownTree` stands for the tree the code runs from; neither has a registry until a test adds one. */
async function withHostLayout<T>(run: (at: { state: string; install: string; ownTree: string; config: typeof loadConfig }) => Promise<T> | T): Promise<T> {
  const base = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18118-`));
  try {
    const state = join(base, "state"), ownTree = join(base, "own");
    mkdirSync(join(state, "state"), { recursive: true });
    mkdirSync(ownTree);
    return await run({ state, install: join(state, "daemon-install"), ownTree, config: (() => ({ root: state })) as unknown as typeof loadConfig });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

/** The real deps without the marker that refuses production seams under the test runner. Object.entries skips symbols. */
const explicitSeam = <D extends object>(real: D): D => Object.fromEntries(Object.entries(real)) as D;

const undeclaredRows = (config: typeof loadConfig): Array<Record<string, unknown>> => {
  let text: string;
  try {
    text = readFileSync(ledgerPathFor(config()), "utf8");
  } catch (error) {
    // Reason: a run that wrote no row leaves no ledger file; any other failure is a real one.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.step === "automerge.mode_undeclared");
};

test("W1-T18118: with the registry in core's checkout and none in the state folder, a shadow daemon's plan arm is refused with no gh call", async () => {
  for (const place of ["install", "ownTree"] as const) {
    await withHostLayout((at) => withGhShim([], async (shim) => {
      putRegistry(at[place], registry("shadow"));
      const awaited = await armAutoMergeDetailedAsync(PR_URL, TASK_ID, explicitSeam(realArmDepsAsync(at.config, undefined, at.ownTree)));
      const sync = armAutoMergeDetailed(PR_URL, TASK_ID, explicitSeam(realArmDeps(at.config, undefined, at.ownTree)));
      assert.equal(awaited.outcome, "shadow-refused", place);
      assert.equal(sync.outcome, "shadow-refused", place);
      assert.deepEqual(shim.calls(), [], "no head read, no --auto, no direct merge");
      assert.deepEqual(undeclaredRows(at.config), []);
    }));
  }
});

test("W1-T18118: a process started with --repo-root on a product reads core's registry, not the product's", async (t) => {
  await withHostLayout((at) => {
    const checkout = gitRepo({ kind: "t18118-product" });
    t.after(() => checkout.cleanup());
    const product = putRegistry(checkout.dir, "instances: {}\n");
    const rows = parseInstanceRegistry(INSTANCE_REGISTRY_FIXTURE).instances;
    assert.ok(rows.length > 1, "positive control: core's registry has rows");
    const fixture = writeRegistryFixtures(at.ownTree);
    const source = [
      'import fs from "node:fs";',
      'import { relative } from "node:path";',
      'import { syncBuiltinESMExports } from "node:module";',
      `import { repoRoot } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/repo-location.ts")).href)};`,
      // Keep the real engine-tree decision and serve the fixture at its file read.
      "const read = fs.readFileSync;",
      `fs.readFileSync = (path, ...args) => read(typeof path === "string" && relative(${JSON.stringify(REPO_ROOT)}, path) === ".remudero/daemon-instances.yaml" ? ${JSON.stringify(fixture)} : path, ...args);`,
      "syncBuiltinESMExports();",
      `const { runningInstanceMode } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/instance-mode.ts")).href)});`,
      `const repos = ${JSON.stringify(rows.map((row) => row.repo))};`,
      "console.log(JSON.stringify({ repoRoot, modes: repos.map((repo) => runningInstanceMode(repo, [])) }));",
    ].join("\n");
    const script = join(at.state, "read-mode.mjs");
    writeFileSync(script, source);
    const tsx = pathToFileURL(createRequire(join(REPO_ROOT, "package.json")).resolve("tsx")).href;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^RMD_(SELECTED_)?INSTANCE_/.test(key)));
    const read = JSON.parse(execFileSync(process.execPath, ["--import", tsx, script, "plan", "--repo-root", product],
      { cwd: product, encoding: "utf8", env })) as { repoRoot: string; modes: string[] };
    assert.equal(read.repoRoot, product, "positive control: the process does treat the product as its repository");
    assert.deepEqual(read.modes, rows.map((row) => row.mode ?? "live"));
  });
});

test("W1-T18118: an arm for a repository that no registry declares goes on as live and writes automerge.mode_undeclared", async () => {
  await withHostLayout(async (at) => {
    putRegistry(at.install, registry("shadow", "acme/another-game"));
    assert.equal(await realArmDepsAsync(at.config, undefined, at.ownTree).shadowInstance?.(PR_URL), false);
    const rows = undeclaredRows(at.config);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.repo, REPO);
    assert.equal(rows[0]?.pr_number, 181);
    assert.equal(rows[0]?.mode, "live");
  });
});

test("W1-T18118: a ledger that takes no row leaves the mode answer alone and says so on stderr", async (t) => {
  await withHostLayout(async (at) => {
    mkdirSync(ledgerPathFor(at.config()), { recursive: true });
    const said = t.mock.method(console, "error", () => {});
    assert.equal(await realArmDepsAsync(at.config, undefined, at.ownTree).shadowInstance?.(PR_URL), false);
    assert.equal(said.mock.callCount(), 1);
    assert.match(String(said.mock.calls[0]?.arguments[0]), /acme\/word-game is treated as live, and the ledger row failed/);
  });
});

test("W1-T18118: a declared live repository still arms, and its arm writes no undeclared row", async () => {
  await withHostLayout(async (at) => {
    putRegistry(at.install, registry("live"));
    assert.equal(await realArmDepsAsync(at.config, undefined, at.ownTree).shadowInstance?.(PR_URL), false);
    assert.deepEqual(undeclaredRows(at.config), []);
  });
});

test("W1-T18118: when two trees declare a repository, the tree the code runs from decides", async () => {
  await withHostLayout((at) => {
    putRegistry(at.ownTree, registry("live"));
    putRegistry(at.install, registry("shadow"));
    assert.equal(runningInstanceMode(REPO, [at.install], at.ownTree), "live");
    putRegistry(at.ownTree, registry("shadow"));
    putRegistry(at.install, registry("live"));
    assert.equal(runningInstanceMode(REPO, [at.install], at.ownTree), "shadow");
    putRegistry(at.ownTree, "instances:\n  game:\n    github_repo: acme/word-game\n    mode: bogus\n");
    assert.equal(runningInstanceMode(REPO, [at.install], at.ownTree), "live", "invalid text declares nothing, so the next tree is asked");
  });
});
