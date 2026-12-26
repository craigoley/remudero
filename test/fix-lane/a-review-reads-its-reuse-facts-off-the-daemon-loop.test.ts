/**
 * A review reads its own diff's digest and merge base from GitHub, so a later refresh can keep its verdict.
 *
 * OBSERVED 2026-12-26 on core: a synchronous `gh` made that read and held the daemon's loop for 22.8 s in 22 stalls over
 * two hours, up to 1.9 s each. The loop now keeps turning while GitHub answers.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runReview } from "#test/helpers/run-task-test.js";

const PR = "https://github.com/acme/remudero/pull/1";
const DIFF = "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+export const READY = true;\n";
const COMPARE = JSON.stringify({ merge_base_commit: { sha: "b".repeat(40) },
  files: [{ filename: "src/marker.ts", status: "added", sha: "c".repeat(40), patch: "@@ -0,0 +1 @@\n+export const READY = true;" }] });

/** One review of a real head whose compare read answers as given; counts the loop turns taken while that read is out. */
async function review(t: TestContext, compare: { stdout?: string; stderr?: string; exit?: number; delaySeconds?: number }) {
  const repo = gitRepo({ scope: t, kind: "reuse-facts-loop" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "export const READY = true;\n");
  repo.git("add", "src/marker.ts");
  repo.git("commit", "-qm", "fixture source");
  const headSha = repo.git("rev-parse", "HEAD");
  const doneFile = join(repo.dir, ".git", "compare-answered");
  const shim = ghShim([{ when: "/compare/main...", ...compare, doneFile },
    { when: "pulls/1", stdout: JSON.stringify({ number: 1, state: "open", body: "", head: { ref: "fixture", sha: headSha }, html_url: PR }) },
    { when: "pr diff", stdout: DIFF }, { when: "/statuses?", stdout: "[[]]" }, { when: "api", stdout: "{}" }]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const previousPath = process.env.PATH;
  const compares = (): number => shim.calls().filter((call) => call.includes("/compare/main...")).length;
  let turnsWhileOut = 0;
  const beat = setInterval(() => { if (compares() > 0 && !existsSync(doneFile)) turnsWhileOut += 1; }, 20);
  try {
    process.env.PATH = `${shim.dir}:${previousPath ?? ""}`;
    const verdict = await runReview({ owner: "acme", repo: "remudero", prUrl: PR, report: "the marker is present",
      task: { id: "W1-T1", files: ["src/marker.ts"], acceptance: [{ claim: "the marker is present", proof: "grep: READY in src/marker.ts" }], risk: "low", budget_usd: 0.5 },
      settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, claudeBin: "/unused" } as never,
      headCheckoutDir: repo.dir, ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), runId: "reuse-facts-loop",
      log: () => {}, say: () => {}, account: (result: WorkerResult) => result, spawnReviewer: false,
      disarm: () => "not-armed", arm: () => "ledger-refused" });
    return { verdict, turnsWhileOut, compares: compares() };
  } finally {
    clearInterval(beat);
    process.env.PATH = previousPath;
  }
}

test("the loop keeps turning while a review reads its reuse facts from GitHub", { timeout: 120_000 }, async (t) => {
  const { verdict, turnsWhileOut, compares } = await review(t, { stdout: COMPARE, delaySeconds: 2 });
  assert.equal(compares, 1, "the review asked GitHub for the compare");
  assert.equal(verdict.mergeBaseSha, "b".repeat(40));
  assert.match(verdict.ownDiffDigest ?? "", /./);
  assert.ok(turnsWhileOut > 0, "the loop never turned while the read was out");
});

test("a compare GitHub refuses leaves the verdict without reuse facts", { timeout: 120_000 }, async (t) => {
  const { verdict, compares } = await review(t, { stderr: "gh: Not Found (HTTP 404)", exit: 1 });
  assert.ok(compares >= 1);
  assert.equal(verdict.mergeBaseSha, undefined);
  assert.equal(verdict.ownDiffDigest, undefined);
  assert.notEqual(verdict.state, undefined);
});
