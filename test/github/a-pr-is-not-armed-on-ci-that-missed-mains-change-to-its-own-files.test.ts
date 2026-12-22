import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attemptArm,
  attemptArmAsync,
  logArmAttribution,
  type ArmDeps,
} from "#src/lib/arm-auto-merge.js";
import { runStepsSync } from "#src/lib/git-push.js";
import { readOwnFilesSteps, type OwnFilesReadings } from "#src/lib/plan-pr-merge-safety.js";

type ArmMergeFacts = ReturnType<NonNullable<ArmDeps["readMergeFacts"]>>;

const PR = "https://github.com/craigoley/remudero/pull/21622";
const HEAD = "21622abcde21622abcde21622abcde21622abcde";
const FILE = "src/cli/commands/fix.ts";
const BEHIND: ArmMergeFacts = { mergeable: "MERGEABLE", behindBy: 3, mergeableState: "clean" };
const NO_OVERLAP: OwnFilesReadings = { prFiles: [FILE], mainFiles: { files: ["src/lib/sweep.ts"], truncated: false } };

function harness(options: {
  facts?: () => ArmMergeFacts;
  head?: () => string;
  own?: () => OwnFilesReadings;
  ledger?: Array<Record<string, unknown>>;
  cleanRefusal?: boolean;
  armError?: string;
  update?: () => { ok: boolean; error?: string };
} = {}) {
  const calls: string[] = [];
  const said: string[] = [];
  const deps: ArmDeps = {
    headSha: () => { calls.push("headSha"); return options.head?.() ?? HEAD; },
    ledgerLines: () => options.ledger ?? [],
    readPlanTouch: () => "untouched",
    readMergeFacts: () => { calls.push("readMergeFacts"); return options.facts?.() ?? BEHIND; },
    readOwnFiles: () => { calls.push("readOwnFiles"); return options.own?.() ?? NO_OVERLAP; },
    updateBranch: () => { calls.push("updateBranch"); return options.update?.() ?? { ok: true }; },
    armAuto: () => {
      calls.push("armAuto");
      if (options.cleanRefusal) throw new Error("Pull request is in clean status");
      if (options.armError) throw new Error(options.armError);
    },
    mergeDirect: () => { calls.push("mergeDirect"); },
    disableAuto: () => { calls.push("disableAuto"); },
    say: (msg) => { said.push(msg); },
  };
  const asyncDeps: ArmDeps<true> = {
    ...deps,
    headSha: async (url) => deps.headSha(url),
    readMergeFacts: async (url) => deps.readMergeFacts!(url),
    readOwnFiles: async (url) => deps.readOwnFiles!(url),
    updateBranch: async (url) => deps.updateBranch!(url),
    armAuto: async (url) => deps.armAuto(url),
    mergeDirect: async (url) => deps.mergeDirect(url),
  };
  return { deps, asyncDeps, calls, said };
}

function overlappingCompare(): OwnFilesReadings {
  return runStepsSync(readOwnFilesSteps({ owner: "craigoley", repo: "remudero", prNumber: 21622 }, (args) => {
    if (args[1].endsWith("/pulls/21622")) return { base: { ref: "main" }, head: { sha: HEAD } };
    const files = [{ filename: FILE, status: "modified", patch: "@@ -1 +1 @@\n-before\n+after" }];
    if (args[1].endsWith(`/compare/main...${HEAD}`)) {
      return { files, merge_base_commit: { sha: "base" }, base_commit: { sha: "tip" } };
    }
    assert.equal(args[1], "repos/craigoley/remudero/compare/base...tip");
    return { files };
  }));
}

test("W1-T16152 criterion 1: a behind PR whose own file main changed is updated, not armed", async () => {
  for (const asyncDriver of [false, true]) {
    const readings = overlappingCompare();
    const h = harness({ own: () => readings });
    const result = asyncDriver ? await attemptArmAsync(PR, h.asyncDeps, HEAD) : attemptArm(PR, h.deps, HEAD);
    assert.equal(result.outcome, "direct-merge-updated");
    assert.deepEqual(h.calls, ["readMergeFacts", "readOwnFiles", "updateBranch"]);
    assert.equal(result.directMergePreflight?.reason, "main_changed_own_files");
    assert.equal(result.directMergePreflight?.ownFilesCause, "overlap");
    assert.deepEqual(result.directMergePreflight?.mainChangedOwnFiles, [FILE]);
    assert.equal(result.directMergePreflight?.priorHeadSha, HEAD);
    assert.equal(result.directMergePreflight?.behindBy, 3);
    assert.match(h.said.join("\n"), /automerge\.direct_merge_updated .*reason=main_changed_own_files .*files=src\/cli\/commands\/fix.ts/);
    const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
    logArmAttribution((step, extra) => { rows.push({ step, extra }); }, result.outcome, PR, "W1-T16152", "review", {}, undefined, result.directMergePreflight);
    const row = rows.find((r) => r.step === "automerge.direct_merge_updated")?.extra;
    assert.equal(row?.reason, "main_changed_own_files");
    assert.deepEqual(row?.main_changed_own_files, [FILE]);
  }
});

test("W1-T16152 criterion 2: an unread list or a spent head is never armed", async () => {
  const unread: Array<() => OwnFilesReadings> = [
    () => { throw new Error("GitHub compare unavailable"); },
    () => ({ error: "compare named no merge base" }),
    () => ({ mainFiles: { files: [FILE], truncated: false } }),
    () => ({ prFiles: [FILE] }),
    () => ({ prFiles: [FILE], mainFiles: { files: [], truncated: true } }),
  ];
  for (const own of unread) {
    const h = harness({ own });
    const result = await attemptArmAsync(PR, h.asyncDeps, HEAD);
    assert.equal(result.outcome, "direct-merge-updated");
    assert.equal(result.directMergePreflight?.reason, "main_changed_own_files");
    assert.equal(result.directMergePreflight?.ownFilesCause, "unread");
    assert.deepEqual(h.calls, ["readMergeFacts", "readOwnFiles", "updateBranch"]);
  }
  const prior = { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", pr_url: PR, prior_head_sha: HEAD };
  for (const asyncDriver of [false, true]) {
    const h = harness({ own: overlappingCompare, ledger: [prior] });
    const result = asyncDriver ? await attemptArmAsync(PR, h.asyncDeps, HEAD) : attemptArm(PR, h.deps, HEAD);
    assert.equal(result.outcome, "direct-merge-preflight-refused");
    assert.equal(result.directMergePreflight?.remedy, "retry-later");
    assert.equal(result.directMergePreflight?.reason, "main_changed_own_files");
    assert.deepEqual(h.calls, ["readMergeFacts", "readOwnFiles"]);
  }
  const moved = harness({ own: overlappingCompare, ledger: [{ ...prior, prior_head_sha: "older" }] });
  assert.equal((await attemptArmAsync(PR, moved.asyncDeps)).outcome, "direct-merge-updated");
  assert.ok(moved.calls.includes("headSha"));
});

test("unread merge facts withhold an arm until the next pass", async () => {
  const readings: Array<[string | undefined, () => ArmMergeFacts]> = [
    [undefined, () => ({})],
    [undefined, () => ({ behindBy: -1 })],
    [undefined, () => ({ behindBy: 0.5 })],
    ["REST unavailable", () => { throw new Error("REST unavailable"); }],
  ];
  for (const [error, facts] of readings) {
    const h = harness({ facts });
    const result = await attemptArmAsync(PR, h.asyncDeps, HEAD);
    assert.equal(result.outcome, "direct-merge-preflight-refused");
    assert.equal(result.directMergePreflight?.remedy, "retry-later");
    assert.equal(result.directMergePreflight?.error, error);
    // W1-T17812: only a read that gave no behind_by is asked again; a nonsense distance or a thrown read is final this pass.
    const reads = error === undefined && facts().behindBy === undefined ? 4 : 1;
    assert.deepEqual(h.calls, Array.from({ length: reads }, () => "readMergeFacts"));
  }
  const missingHead = harness({ own: overlappingCompare, head: () => { throw new Error("head unavailable"); } });
  const result = await attemptArmAsync(PR, missingHead.asyncDeps);
  assert.equal(result.outcome, "direct-merge-preflight-refused");
  assert.equal(result.directMergePreflight?.error, "head unavailable");
  assert.equal(result.directMergePreflight?.reason, "main_changed_own_files");
  assert.deepEqual(missingHead.calls, ["headSha", "readMergeFacts", "readOwnFiles", "headSha"]);
  assert.match(missingHead.said.join("\n"), /direct_merge_preflight_head_unavailable \(W1-T16152\): head unavailable — arm withheld/);
});

test("behind_by 0 arms as today even before GitHub settles mergeability", async () => {
  for (const mergeable of ["UNKNOWN", "CONFLICTING", undefined]) {
    const h = harness({ facts: () => ({ behindBy: 0, ...(mergeable !== undefined ? { mergeable } : {}) }) });
    assert.equal((await attemptArmAsync(PR, h.asyncDeps, HEAD)).outcome, "armed", String(mergeable));
    assert.deepEqual(h.calls, ["readMergeFacts", "armAuto"]);
  }
});

test("the quota fallback's preflight reuses the pre-arm head and facts instead of reading them again", async () => {
  for (const asyncDriver of [false, true]) {
    for (const prior of [HEAD, undefined]) {
      const h = harness({ facts: () => ({ ...BEHIND, behindBy: 0 }), armError: "API rate limit exceeded" });
      const result = asyncDriver ? await attemptArmAsync(PR, h.asyncDeps, prior) : attemptArm(PR, h.deps, prior);
      assert.equal(result.outcome, "direct-merged");
      assert.equal(result.directMergePreflight?.remedy, "direct-merge");
      assert.equal(result.directMergePreflight?.priorHeadSha, HEAD);
      assert.equal(result.directMergePreflight?.behindBy, 0);
      assert.deepEqual(h.calls, [...(prior === undefined ? ["headSha"] : []), "readMergeFacts", "armAuto", "mergeDirect"]);
    }
  }
  const unsettled = harness({ facts: () => ({ behindBy: 0, mergeable: "CONFLICTING" }), armError: "API rate limit exceeded" });
  assert.equal((await attemptArmAsync(PR, unsettled.asyncDeps, HEAD)).outcome, "direct-merge-preflight-refused");
  assert.deepEqual(unsettled.calls, ["readMergeFacts", "armAuto"]);
});

test("refresh-relevant main changes also prevent an arm, and update failures remain visible", async () => {
  const own = () => ({ prFiles: [FILE], mainFiles: { files: ["package.json"], truncated: false } });
  const h = harness({ own });
  const result = await attemptArmAsync(PR, h.asyncDeps, HEAD);
  assert.equal(result.outcome, "direct-merge-updated");
  assert.equal(result.directMergePreflight?.ownFilesCause, "baseline");
  assert.deepEqual(result.directMergePreflight?.mainChangedOwnFiles, ["package.json"]);
  for (const update of [() => ({ ok: false, error: "update refused" }), () => { throw new Error("update refused"); }]) {
    const failed = harness({ own, update });
    const outcome = attemptArm(PR, failed.deps, HEAD);
    assert.equal(outcome.outcome, "direct-merge-update-failed");
    assert.equal(outcome.directMergePreflight?.error, "update refused");
    assert.deepEqual(failed.calls, ["readMergeFacts", "readOwnFiles", "updateBranch"]);
  }
});

test("W1-T16152 criterion 3: no-overlap-arms-unchanged and the clean-status fallback still runs its direct preflight", async () => {
  for (const asyncDriver of [false, true]) {
    for (const behindBy of [0, 3]) {
      const h = harness({ facts: () => ({ ...BEHIND, behindBy }), ...(behindBy === 0 ? { own: overlappingCompare } : {}) });
      const result = asyncDriver ? await attemptArmAsync(PR, h.asyncDeps, HEAD) : attemptArm(PR, h.deps, HEAD);
      assert.equal(result.outcome, "armed");
      assert.deepEqual(h.calls, behindBy === 0 ? ["readMergeFacts", "armAuto"] : ["readMergeFacts", "readOwnFiles", "armAuto"]);
    }
    const h = harness({ cleanRefusal: true });
    const merged = asyncDriver ? await attemptArmAsync(PR, h.asyncDeps, HEAD) : attemptArm(PR, h.deps, HEAD);
    assert.equal(merged.outcome, "direct-merged");
    assert.equal(merged.directMergePreflight?.remedy, "direct-merge");
    assert.equal(merged.directMergePreflight?.behindBy, 3);
    assert.deepEqual(h.calls, ["readMergeFacts", "readOwnFiles", "armAuto", "readMergeFacts", "readOwnFiles", "mergeDirect"]);
    let reads = 0;
    const changedDuringArm = harness({ cleanRefusal: true, own: () => ++reads === 1 ? NO_OVERLAP : overlappingCompare() });
    const updated = asyncDriver
      ? await attemptArmAsync(PR, changedDuringArm.asyncDeps, HEAD)
      : attemptArm(PR, changedDuringArm.deps, HEAD);
    assert.equal(updated.outcome, "direct-merge-updated");
    assert.equal(updated.directMergePreflight?.reason, "main_changed_own_files");
    assert.deepEqual(changedDuringArm.calls, ["readMergeFacts", "readOwnFiles", "armAuto", "readMergeFacts", "readOwnFiles", "updateBranch"]);
  }
  const noOverlap = harness({ head: () => { throw new Error("head unavailable"); } });
  assert.equal(attemptArm(PR, noOverlap.deps).outcome, "armed");
  assert.deepEqual(noOverlap.calls, ["headSha", "readMergeFacts", "readOwnFiles", "armAuto"]);
});

test("merge-queue branches and an arm GitHub already holds retain their existing path", async () => {
  for (const mode of ["queue", "standing"]) {
    const h = harness({ own: overlappingCompare });
    if (mode === "queue") h.asyncDeps.mergeQueue = async () => true;
    else h.asyncDeps.armStanding = true;
    assert.equal((await attemptArmAsync(PR, h.asyncDeps, HEAD)).outcome, "armed");
    assert.deepEqual(h.calls, ["armAuto"]);
  }
});
