/**
 * IDPLACEHOLDER: the changed-task lint child launches from the harness, not from the invoking checkout.
 *
 * OBSERVED 2026-12-15: lintPlanForReview built its child as childEntryArgv(repoRoot, …, "src/run-task.ts"), and
 * repoRoot is the git toplevel of the invoking cwd. Run from a product checkout (the W1-T12517 scenario), the child
 * was `<product>/src/run-task.ts`, which does not exist: ERR_MODULE_NOT_FOUND, exit 1, "lint-plan exited 1 with no
 * summary", so every plan or triage filing from there went unlinted.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, "package.json")).resolve("tsx")).href;

const TASK = (id: string): string => [
  `- id: ${id}`, `  title: "a product task the lint can read"`, "  repo: target", "  depends_on: []", "  type: implement",
  "  verify: auto", "  status: queued", "  attempts: 0", "  files: [src/a.ts]", "  acceptance:",
  '    - claim: "the thing holds"', '      proof: "grep: thing in src/a.ts"', "",
].join("\n");

/** A product checkout with no src/run-task.ts: main holds one task, the head adds a second. */
function productCheckout(): { root: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "lint-launch-"));
  const bare = join(root, "origin.git");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare], { env: GIT_ENV });
  const head = join(root, "target");
  execFileSync("git", ["init", "--quiet", "-b", "main", head], { env: GIT_ENV });
  mkdirSync(join(head, "plan"), { recursive: true });
  writeFileSync(join(head, "plan", "tasks.yaml"), TASK("TARGET-T1"));
  git(head, "add", "-A");
  git(head, "commit", "--quiet", "-m", "seed");
  git(head, "remote", "add", "origin", bare);
  git(head, "push", "--quiet", "origin", "main");
  writeFileSync(join(head, "plan", "tasks.yaml"), TASK("TARGET-T1") + TASK("TARGET-T2"));
  git(head, "commit", "--quiet", "-am", "file TARGET-T2");
  return { root, head };
}

/** lintPlanForReview, imported in a REAL child whose cwd is the product checkout, so repoRoot resolves there. */
function lintFromProductCwd(head: string): { ran: boolean; reason?: string; checked?: number } {
  const driver = `const { lintPlanForReview } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href)});
process.stdout.write("\\nOUTCOME " + JSON.stringify(await lintPlanForReview(${JSON.stringify(head)})) + "\\n");
process.exit(0);`;
  const out = execFileSync(process.execPath, ["--import", TSX_LOADER, "--input-type=module", "--eval", driver], {
    cwd: head, encoding: "utf8", env: { ...GIT_ENV, RMD_SELF_SYNC_DONE: "1" }, maxBuffer: 64 * 1024 * 1024, timeout: 300_000,
  });
  const line = out.split("\n").find((l) => l.startsWith("OUTCOME "));
  assert.ok(line, `the driver printed its outcome; got: ${out.slice(-2000)}`);
  return JSON.parse(line.slice("OUTCOME ".length)) as { ran: boolean; reason?: string; checked?: number };
}

test("IDPLACEHOLDER criterion 1: a changed-task lint called from a product checkout with no src/run-task.ts runs and reads the changed task", () => {
  const { root, head } = productCheckout();
  try {
    const outcome = lintFromProductCwd(head);
    assert.equal(outcome.ran, true, `the lint ran; on origin/main it reads "${outcome.reason}"`);
    assert.equal(outcome.checked, 1, "it checked the one task the head changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
