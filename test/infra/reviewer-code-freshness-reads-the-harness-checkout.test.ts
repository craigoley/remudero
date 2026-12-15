/**
 * W1-T16993: reviewer code freshness reads the harness checkout, never the product checkout a --repo-root names.
 *
 * OBSERVED 2026-12-15 (remudero-site #350, #373, #377): a product plan run reviewed its own PR in a process whose
 * repoRoot was the site checkout. `rmd review`'s default freshness read was checkReviewerCodeFreshnessAsync(repoRoot),
 * so it compared the SITE's HEAD with the SITE's origin/main, read "fresh", and stamped the site commit as the
 * `[review code ...]` of a core reviewer. Stale reviewer code could never be refused there.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { originWithClone } from "#test/helpers/git-repo.js";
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
