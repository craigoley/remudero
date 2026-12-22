/**
 * W1-T16993: reviewer code freshness reads the harness checkout, never the product checkout a --repo-root names.
 *
 * OBSERVED 2026-12-15 (remudero-site #350, #373, #377): a product plan run reviewed its own PR in a process whose
 * repoRoot was the site checkout. `rmd review`'s default freshness read was checkReviewerCodeFreshnessAsync(repoRoot),
 * so it compared the SITE's HEAD with the SITE's origin/main, read "fresh", and stamped the site commit as the
 * `[review code ...]` of a core reviewer. Stale reviewer code could never be refused there.
 *
 * W1-T17931: the reading judges the code the process LOADED. OBSERVED 2026-12-22: a daemon that had loaded b8ff8a006
 * reviewed a PR while its checkout stood on cde30c3b9. The start check read the checkout and answered "fresh", so the
 * old code reviewed the PR again, and the status named the newer commit.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { checkReviewerCodeFreshnessAsync, SELF_SYNC_GUARD_ENV } from "#src/lib/self-sync.js";
import { gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, "package.json")).resolve("tsx")).href;

/** A product checkout: a git work tree with no src/ of its own. */
function seedProduct(): { root: string; product: string } {
  const root = mkdtempSync(join(tmpdir(), "rmd-reviewer-code-root-"));
  const product = join(root, "product");
  originWithClone(product, { seed: { "README.md": "a product\n" } });
  return { root, product };
}

/** The directory `rmd review`'s default reading hands the freshness service, from a REAL child whose cwd and
 *  `--repo-root` both name the product, so repoRoot resolves there. */
function freshnessDirFromProduct(product: string): { readDir: string; repoRoot: string; status: string } {
  const driver = `const { reviewerCodeFreshnessAtHarness } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "cli", "commands", "review.ts")).href)});
const { repoRoot } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "lib", "repo-location.ts")).href)});
let readDir = "";
const reading = await reviewerCodeFreshnessAtHarness({ checkServiceFreshnessAsync: async (dir) => { readDir = dir; return { status: "degraded", reason: "probe" }; } });
process.stdout.write("\\nOUTCOME " + JSON.stringify({ readDir, repoRoot, status: reading.status }) + "\\n");
process.exit(0);`;
  const out = execFileSync(process.execPath, ["--import", TSX_LOADER, "--input-type=module", "--eval", driver, "--", "review", "--repo-root", product], {
    cwd: product, encoding: "utf8", env: { ...process.env, RMD_SELF_SYNC_DONE: "1" }, maxBuffer: 64 * 1024 * 1024, timeout: 300_000,
  });
  const line = out.split("\n").find((l) => l.startsWith("OUTCOME "));
  assert.ok(line, `the driver printed its outcome; got: ${out.slice(-2000)}`);
  return JSON.parse(line.slice("OUTCOME ".length)) as { readDir: string; repoRoot: string; status: string };
}

test("W1-T16993 criterion 1: rmd review's default reviewer-code reading names the harness checkout when --repo-root names a product", () => {
  const { root, product } = seedProduct();
  try {
    const outcome = freshnessDirFromProduct(product);
    assert.equal(realpathSync(outcome.repoRoot), realpathSync(product), "control: repoRoot resolved to the product checkout");
    assert.equal(realpathSync(outcome.readDir), realpathSync(REPO_ROOT),
      `the reading names the harness; on origin/main it named ${outcome.readDir}`);
    assert.equal(outcome.status, "unreadable", "the probe's degraded service reads as unreadable, as before");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const REVIEW_SOURCE = "src/lib/review.ts";

function commitReviewSource(origin: GitRepo, text: string): string {
  mkdirSync(join(origin.dir, "src", "lib"), { recursive: true });
  writeFileSync(join(origin.dir, REVIEW_SOURCE), text);
  origin.git("add", "-A");
  origin.git("commit", "-q", "-m", "edit");
  return origin.git("rev-parse", "HEAD");
}

/** A checkout that moved to main after a process loaded `loaded` from it; main changed the review code in between. */
function movedUnderTheProcess(t: TestContext): { dir: string; loaded: string; main: string } {
  const origin = gitRepo({ scope: t, kind: "loaded-code-origin" });
  const loaded = commitReviewSource(origin, "export const verdict = 1;\n");
  const main = commitReviewSource(origin, "export const verdict = 2;\n");
  return { dir: gitRepo({ scope: t, cloneFrom: origin.dir, kind: "loaded-code-checkout" }).dir, loaded, main };
}

/** Both routes of the reading: under the self-sync guard, and through the service check. */
const ROUTES = [{ [SELF_SYNC_GUARD_ENV]: "1" }, {}];

test("W1-T17931: loaded reviewer code behind main is stale although the checkout has moved to main", async (t) => {
  const { dir, loaded, main } = movedUnderTheProcess(t);
  for (const env of ROUTES) {
    const reading = await checkReviewerCodeFreshnessAsync(dir, env, { loadedCodeSha: loaded });
    assert.equal(reading.status, "stale", JSON.stringify(reading));
    assert.ok(reading.status === "stale");
    assert.deepEqual([reading.codeSha, reading.originMainSha, reading.changedPaths], [loaded, main, [REVIEW_SOURCE]]);
  }
});

test("W1-T17931: a loaded sha that could not be read is unreadable, never the checkout's answer", async (t) => {
  const { dir } = movedUnderTheProcess(t);
  for (const env of ROUTES) {
    assert.equal((await checkReviewerCodeFreshnessAsync(dir, env, { loadedCodeSha: null })).status, "unreadable");
  }
});

test("W1-T17931: loaded code at main stays fresh, no loaded sha means the checkout", async (t) => {
  const { dir, main } = movedUnderTheProcess(t);
  for (const env of ROUTES) {
    for (const deps of [{ loadedCodeSha: main }, {}]) {
      const reading = await checkReviewerCodeFreshnessAsync(dir, env, deps);
      assert.ok(reading.status === "fresh", JSON.stringify(reading));
      assert.equal(reading.codeSha, main);
    }
  }
});

test("W1-T17931: all three review callers pass the loaded sha", () => {
  const url = pathToFileURL(join(REPO_ROOT, "src", "cli", "commands", "review.ts")).href;
  const driver = `const { reviewerCodeFreshnessAtHarness, REVIEW_CODE_SHA_AT_LOAD } = await import(${JSON.stringify(url)});
let judged = "none";
await reviewerCodeFreshnessAtHarness({ checkServiceFreshnessAsync: async (_dir, _env, deps) => { judged = deps.loadedCodeSha; return { status: "degraded", reason: "probe" }; } });
process.stdout.write("\\nOUTCOME " + JSON.stringify({ judged, loaded: REVIEW_CODE_SHA_AT_LOAD }) + "\\n");
process.exit(0);`;
  const out = execFileSync(process.execPath, ["--import", TSX_LOADER, "--input-type=module", "--eval", driver], {
    cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, RMD_SELF_SYNC_DONE: "1" }, maxBuffer: 64 * 1024 * 1024, timeout: 300_000,
  });
  const line = out.split("\n").find((l) => l.startsWith("OUTCOME "));
  assert.ok(line, `the driver printed its outcome; got: ${out.slice(-2000)}`);
  const { judged, loaded } = JSON.parse(line.slice("OUTCOME ".length)) as { judged: string; loaded: string };
  assert.match(loaded, /^[0-9a-f]{40}/, "control: this process read the sha it loaded");
  assert.equal(judged, loaded);
  const read = (name: string): string => readFileSync(join(REPO_ROOT, "src", "cli", "commands", name), "utf8");
  assert.match(read("sweep.ts"), /reviewerCodeFreshnessImpl \?\? \(\(\) => reviewerCodeFreshnessAtHarness\(\)\)/);
  assert.match(read("daemon.ts"), /decideReviewPath\(\(\) => checkReviewerCodeFreshnessAsync\(effectiveRepoRoot, process\.env, \{ loadedCodeSha: daemonLoadedCodeSha \?\? null \}\)/);
});
