// From 2026-12-13 19:09Z to 2026-12-15 00:07Z three passed docs PRs (#22193, #22214, #22203) were
// refreshed from main 23 times and none merged. Each time another docs PR landed, main's change to the
// regenerated docs/docs-index.json counted as a change to the waiting PR's own files, so the merge
// preflight, the arm preflight and the ready refresh each merged main in again instead of landing it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptArm, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { distanceRefreshCause, mainChangedOwnFiles } from "#src/lib/plan-pr-merge-safety.js";

const PR = "https://github.com/craigoley/remudero/pull/22193";
const HEAD = "c96847c18c96847c18c96847c18c96847c18c968";
const CLEAN = "Pull request is in clean status";
const DOCS_PR = ["docs/docs-index.json", "docs/forensics/rmd-launcher-worker-sandbox-eperm.md"];

test("a docs PR is not an own-file overlap with main's change to the regenerated docs index", () => {
  const base = { files: ["docs/docs-index.json", "docs/recon/parked-remedies-outlive-their-evidence.md"], truncated: false };
  assert.deepEqual(distanceRefreshCause(0, DOCS_PR, base, Infinity), { reason: undefined, files: [] });
  assert.equal(mainChangedOwnFiles({ prFiles: DOCS_PR, mainFiles: base }), undefined);
});

test("a docs PR is still refreshed when main changed its own doc, or a baseline beside the index", () => {
  const ownDoc = { files: ["docs/docs-index.json", "docs/forensics/rmd-launcher-worker-sandbox-eperm.md"], truncated: false };
  assert.deepEqual(mainChangedOwnFiles({ prFiles: DOCS_PR, mainFiles: ownDoc }),
    { cause: "overlap", files: ["docs/forensics/rmd-launcher-worker-sandbox-eperm.md"] });
  const baseline = { files: ["docs/docs-index.json", "scripts/write-only-ledger-step-baseline.json"], truncated: false };
  assert.deepEqual(mainChangedOwnFiles({ prFiles: DOCS_PR, mainFiles: baseline }),
    { cause: "baseline", files: ["scripts/write-only-ledger-step-baseline.json"] });
});

test("a passed docs PR behind main's index change merges as-is instead of being refreshed again", () => {
  const calls: string[] = [];
  const deps = {
    headSha: () => HEAD,
    ledgerLines: () => [],
    armAuto: () => {
      calls.push("armAuto");
      throw Object.assign(new Error("boom"), { stderr: CLEAN });
    },
    mergeDirect: () => void calls.push("mergeDirect"),
    disableAuto: () => {},
    isMerged: () => false,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 3, mergeableState: "clean" }),
    updateBranch: () => {
      calls.push("updateBranch");
      return { ok: true };
    },
    readPlanTouch: () => "untouched",
    readOwnFiles: () => ({ prFiles: DOCS_PR, mainFiles: { files: ["docs/docs-index.json", "src/lib/sweep.ts"], truncated: false } }),
    say: () => {},
  } as unknown as ArmDeps;
  const result = attemptArm(PR, deps, HEAD);
  assert.ok(!calls.includes("updateBranch"), `main's index change alone must not refresh the PR: ${JSON.stringify(result)}`);
  assert.ok(calls.includes("mergeDirect"), `the passed PR lands: ${JSON.stringify(result)}`);
});
