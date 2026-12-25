// W1-T18891: a review's checkout holds its own copy of the shared packages, in a real directory. The rule that skips a pointless
// second run knew only a linked install, so on the host it never skipped one: 246 second runs in 30 hours, and none passed.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { materializeDependencySeed, privateCopyIdentity } from "#src/lib/dependency-seeds.js";
import { execWhitelistedProofAsync, parseWhitelistedProof, ProofCannotLoadError, registerReviewerCheckout } from "#src/lib/review.js";
import { inlineJudgedTally } from "#test/helpers/judged-pool-run.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MISSING_FILE = "TAP version 13\nnot ok 1 - test/load.test.ts\n  error: Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/checkout/src/added.js'\n# tests 1\n# fail 1\n# duration_ms 12\n";
const PASSED = "TAP version 13\n# Subtest: copied install proof\nok 1 - copied install proof\n1..1\n# tests 1\n# pass 1\n# fail 0\n# duration_ms 12\n";

function checkout(t: TestContext, dependencies: Record<string, string> = {}) {
  const root = ownedFixtureDir(t, "rmd-w18891-").dir;
  const cwd = join(root, "checkout");
  mkdirSync(join(cwd, "test", "setup"), { recursive: true });
  const names = Object.keys(dependencies);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "copy", version: "1.0.0", type: "module", dependencies }));
  writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ name: "copy", version: "1.0.0", lockfileVersion: 3, packages: {
    "": { name: "copy", version: "1.0.0", dependencies }, ...Object.fromEntries(names.map((name) => [`node_modules/${name}`, { version: "1.0.0" }])) } }));
  writeFileSync(join(cwd, "test", "setup", "tmp-hygiene.ts"), "");
  writeFileSync(join(cwd, "test", "load.test.ts"), 'test("copied install proof", () => {});\n');
  registerReviewerCheckout(cwd);
  return { root, cwd };
}

/** A checkout holding the copy that a review's priming makes, from a generation with two packages. */
function copied(t: TestContext) {
  const { root, cwd } = checkout(t, { "@scope/tool": "1.0.0", plain: "1.0.0" });
  const made = materializeDependencySeed(cwd, { root: join(root, "seeds"), proof: true, npmVersion: "11.0.0", runInstall: (stage) => {
    for (const name of ["@scope/tool", "plain"]) {
      mkdirSync(join(stage, "node_modules", name), { recursive: true });
      writeFileSync(join(stage, "node_modules", name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    }
  } });
  assert.equal(made.status, "materialized");
  // The store is read-only, so its owner could not remove the fixture.
  for (const entry of readdirSync(join(root, "seeds"), { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o755);
  }
  return cwd;
}

async function runProof(cwd: string, duringRun = () => {}) {
  const proof = parseWhitelistedProof("unit test: copied install proof");
  assert.ok(proof);
  let runs = 0;
  const result = await execWhitelistedProofAsync(proof, cwd, 60_000, async (_command, args) => {
    runs += 1;
    duringRun();
    if (runs > 1) return PASSED + inlineJudgedTally(args, cwd);
    throw Object.assign(new Error("Command failed: node --test"), { status: 1, signal: null, stdout: MISSING_FILE, stderr: "" });
  }, { preflightBrowsers: () => {}, refreshToolchain: () => {} }).catch((error: unknown) => error);
  return { runs, result, rerun: proof.loadRerun };
}

test("W1-T18891: a missing import in a review checkout that primed its own packages runs once", async (t) => {
  const { root, cwd } = checkout(t);
  // The real priming, as on a host with no configured seed store: the copy comes from a store under the state folder.
  const saved = { HOME: process.env.HOME, RMD_DEPENDENCY_SEED_ROOT: process.env.RMD_DEPENDENCY_SEED_ROOT };
  t.after(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  process.env.HOME = root;
  delete process.env.RMD_DEPENDENCY_SEED_ROOT;
  const { runs, result, rerun } = await runProof(cwd);
  assert.ok(readdirSync(join(cwd, "node_modules")).includes(".rmd-dependency-seed.json"), "control: the review's own priming made this install");
  assert.equal(runs, 1);
  assert.equal(rerun, "skipped");
  assert.ok(result instanceof ProofCannotLoadError, "it is still graded as a proof that could not load");
});

test("W1-T18891: a copy that changed or is not intact still gets its second run", async (t) => {
  const again = { runs: 2, result: "pass", rerun: "ran" };
  const intact = copied(t);
  assert.equal((await runProof(intact)).runs, 1, "control: the same copy, untouched, runs once");

  const missing = copied(t);
  assert.deepEqual(await runProof(missing, () => rmSync(join(missing, "node_modules", "@scope", "tool"), { recursive: true, force: true })), again, "a package went missing");

  const lockMoved = copied(t);
  writeFileSync(join(lockMoved, "package-lock.json"), readFileSync(join(lockMoved, "package-lock.json"), "utf8").replace('"plain":"1.0.0"', '"plain":"2.0.0"'));
  assert.deepEqual(await runProof(lockMoved), again, "the lockfile asks for other packages");

  const swapped = copied(t);
  let swaps = 0;
  assert.deepEqual(await runProof(swapped, () => {
    if (swaps++ > 0) return;
    const modules = join(swapped, "node_modules"), old = join(swapped, "old_modules");
    renameSync(modules, old);
    mkdirSync(modules);
    for (const name of readdirSync(old)) renameSync(join(old, name), join(modules, name));
  }), again, "the directory was replaced while the run read it");
});

test("W1-T18891: only an own copy with a readable generation has an identity", (t) => {
  const cwd = copied(t);
  const path = join(cwd, "node_modules", ".rmd-dependency-seed.json");
  const marker = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  assert.ok(privateCopyIdentity(cwd));
  for (const change of [{ checkout: "/another/checkout" }, { method: "readonly-links" }, { key: "0".repeat(64) }, { seed: join(cwd, "no-seed") }, { seed: 7 }]) {
    writeFileSync(path, JSON.stringify({ ...marker, ...change }));
    assert.equal(privateCopyIdentity(cwd), undefined, JSON.stringify(change));
  }
  rmSync(path);
  assert.equal(privateCopyIdentity(cwd), undefined, "a plain install names no generation");
  rmSync(join(cwd, "node_modules"), { recursive: true });
  writeFileSync(join(cwd, "node_modules"), "");
  assert.equal(privateCopyIdentity(cwd), undefined);
});
