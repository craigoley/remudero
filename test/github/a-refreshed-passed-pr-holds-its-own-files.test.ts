// W1-T17010: #22352 passed review three times and took three own-file refreshes before it merged.
// Each refresh re-ran its ~45 min ci-gate and review, and each time another PR merged a change to
// src/run-task.ts inside that lap. Over 7 days, 31 of 45 own-file code refreshes lost their lap that
// way. A passed PR refreshed for main's change to its own files now holds those files: another PR that
// touches them waits until the holder's refreshed head settles, so the holder's next lap converges.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attemptArm, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  measuredRefreshLapsMs, OWN_FILES_HOLD_MIN_LAPS, OWN_FILES_HOLD_QUANTILE, ownFilesHoldExpiryMs, ownFilesHoldFor,
} from "#src/lib/own-files-hold.js";

const HOLDER = "https://github.com/craigoley/remudero/pull/22352";
const OTHER = "https://github.com/craigoley/remudero/pull/22361";
const THIRD = "https://github.com/craigoley/remudero/pull/22400";
const HEAD = "40ca9b0b6f40ca9b0b6f40ca9b0b6f40ca9b0b6f";
const CLEAN = "Pull request is in clean status";
const NOW = Date.parse("2026-12-15T19:40:00.000Z");
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/** `n` settled laps of other PRs: a refresh, then the PR armed `lapMin` minutes later. */
function laps(n: number, lapMin = 60): Array<Record<string, unknown>> {
  return Array.from({ length: n }, (_, i) => {
    const url = `https://github.com/craigoley/remudero/pull/${21000 + i}`;
    const at = NOW - 3 * 24 * 60 * MIN + i * 120 * MIN;
    return [
      { ts: iso(at), step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "baseline", pr_url: url, prior_head_sha: `l${i}` },
      { ts: iso(at + lapMin * MIN), step: "automerge.armed", pr_url: url },
    ];
  }).flat();
}

function hold(url: string, at: number, files: string[], prior = "b05f809976"): Record<string, unknown> {
  return { ts: iso(at), step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "overlap",
    remedy: "update-branch", pr_url: url, prior_head_sha: prior, main_changed_own_files: [files[0]], own_files: files };
}

const HOLDER_FILES = ["src/run-task.ts", "test/infra/a-changed-task-lint-launches-from-the-harness.test.ts"];
const OTHER_FILES = ["src/run-task.ts", "test/a-pr-changed-file-read-is-awaited.test.ts"];

function arm(url: string, ledger: Array<Record<string, unknown>>, prFiles: string[], mainFiles: string[] = []) {
  const calls: string[] = [];
  const said: string[] = [];
  const deps = {
    headSha: () => HEAD,
    ledgerLines: () => ledger,
    armAuto: () => {
      calls.push("armAuto");
      throw Object.assign(new Error("boom"), { stderr: CLEAN });
    },
    mergeDirect: () => void calls.push("mergeDirect"),
    disableAuto: () => {},
    isMerged: () => false,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 2, mergeableState: "clean" }),
    updateBranch: () => {
      calls.push("updateBranch");
      return { ok: true };
    },
    readPlanTouch: () => "untouched",
    readOwnFiles: () => {
      calls.push("readOwnFiles");
      return { prFiles, mainFiles: { files: mainFiles, truncated: false } };
    },
    say: (text: string) => void said.push(text),
  } as unknown as ArmDeps;
  return { result: attemptArm(url, deps, HEAD), calls, said };
}

test("a passed PR waits to merge while the holder's refreshed head already passed review", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const ledger = [...laps(OWN_FILES_HOLD_MIN_LAPS), hold(HOLDER, NOW - 30 * MIN, HOLDER_FILES),
    { ts: iso(NOW - 10 * MIN), step: "review.posted", pr_url: HOLDER, head_sha: HEAD, state: "success" },
    { ts: iso(NOW - 5 * MIN), step: "review.posted", pr_url: OTHER, head_sha: HEAD, state: "success" }];
  const { result, calls } = arm(OTHER, ledger, OTHER_FILES);
  assert.ok(!calls.includes("mergeDirect") && !calls.includes("armAuto"), `held: ${JSON.stringify(result)}`);
  assert.equal(result.outcome, "direct-merge-preflight-refused");
  assert.equal(result.directMergePreflight?.reason, "own_files_held");
  assert.equal(result.directMergePreflight?.remedy, "retry-later");
  assert.equal(result.directMergePreflight?.ownFilesHeldBy, HOLDER);
  assert.deepEqual(result.directMergePreflight?.ownFilesHeldFiles, ["src/run-task.ts"]);
  // A PR whose files miss the holder's merges as before.
  const apart = arm(OTHER, ledger, ["src/lib/inbox.ts"]);
  assert.ok(apart.calls.includes("mergeDirect"), JSON.stringify(apart.result));
});

test("an own-file refresh records the PR's own files its refreshed head holds", () => {
  const { result, calls } = arm(HOLDER, [], HOLDER_FILES, ["src/run-task.ts"]);
  assert.ok(calls.includes("updateBranch"));
  assert.equal(result.directMergePreflight?.ownFilesCause, "overlap");
  assert.deepEqual(result.directMergePreflight?.ownFiles, HOLDER_FILES);
});

test("a hold ends when the holder merges, is armed, is refreshed again or its refreshed head stops progressing", () => {
  const base = [...laps(OWN_FILES_HOLD_MIN_LAPS), hold(HOLDER, NOW - 30 * MIN, HOLDER_FILES)];
  assert.ok(ownFilesHoldFor(base, OTHER, OTHER_FILES, NOW).heldBy !== undefined);
  const after = NOW - 10 * MIN;
  for (const end of [
    { ts: iso(after), step: "pr.terminal", pr_url: HOLDER, state: "merged" },
    { ts: iso(after), step: "automerge.armed", pr_url: HOLDER },
    { ts: iso(after), step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352, head_sha: HEAD, blocker: "base-red" },
    { ts: iso(after), step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352, head_sha: HEAD, blocker: "own-red" },
    { ts: iso(after), step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352, head_sha: HEAD, blocker: "review-failed" },
    // A row that names the PR by number alone counts as the holder's.
    { ts: iso(after), step: "sweep.disposed", pr_number: 22352, head_sha: HEAD, blocker: "conflict" },
  ]) {
    assert.equal(ownFilesHoldFor([...base, end], OTHER, OTHER_FILES, NOW).heldBy, undefined, `${JSON.stringify(end)} ends the hold`);
  }
  // Its refreshed head still on its way (CI or review pending) keeps the hold; the replaced head's rows say nothing.
  for (const going of [
    { ts: iso(after), step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352, head_sha: HEAD, blocker: "awaiting-ci" },
    { ts: iso(after), step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352, head_sha: "b05f809976", blocker: "own-red" },
  ]) {
    assert.equal(ownFilesHoldFor([...base, going], OTHER, OTHER_FILES, NOW).heldBy?.prUrl, HOLDER, JSON.stringify(going));
  }
  // An ended hold stays ended through rotation: a same-head CI rerun's poll replaces the unacted own-red poll that
  // settled it, rotation keeps only the newer poll, and the lap row it carries still settles the hold.
  const reran = [...base,
    { ts: iso(after), run_id: "sweep", task_id: "SWEEP", step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352, head_sha: HEAD,
      blocker: "own-red", acted: false },
    { ts: iso(after + MIN), run_id: "sweep", task_id: "SWEEP", step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352,
      head_sha: HEAD, blocker: "awaiting-ci", acted: false }];
  assert.equal(ownFilesHoldFor(reran, OTHER, OTHER_FILES, NOW).heldBy, undefined, "setup: the own-red poll ended the hold");
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t17010-rerun-`));
  try {
    const path = join(dir, "ledger.ndjson");
    const noise = Array.from({ length: 400 }, (_, n) => ({ step: "ci.polling", run_id: `noise-${n}`, detail: "x".repeat(120) }));
    writeFileSync(path, [...reran, ...noise].map((r) => JSON.stringify(r)).join("\n") + "\n");
    assert.equal(rotateLedger(path, { ceilingBytes: 40_000, now: () => new Date(NOW) }).rotated, true, "setup: the file rotated");
    const kept = readLedgerLines(path) as Array<Record<string, unknown>>;
    assert.equal(kept.some((r) => r.step === "sweep.disposed" && r.blocker === "own-red"), false, "setup: rotation dropped the settling poll");
    assert.equal(ownFilesHoldFor(kept, OTHER, OTHER_FILES, NOW).heldBy, undefined, "the rotated ledger keeps the hold ended");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a merge ledgered only as verdict.merged settles the lap, and rotation keeps it", () => {
  const started = NOW - 30 * MIN;
  const base = [...laps(OWN_FILES_HOLD_MIN_LAPS), hold(HOLDER, started, HOLDER_FILES)];
  assert.ok(ownFilesHoldFor(base, OTHER, OTHER_FILES, NOW).heldBy !== undefined, "setup: the hold is live");
  for (const merged of [
    { ts: iso(started + 20 * MIN), step: "verdict.merged", verdict: "merged", pr_url: HOLDER, pr_number: 22352 },
    { ts: iso(started + 20 * MIN), step: "verdict", verdict: "merged", pr_url: HOLDER, pr_number: 22352 },
  ]) {
    const rows = [...base, merged];
    assert.equal(ownFilesHoldFor(rows, OTHER, OTHER_FILES, NOW).heldBy, undefined, `${merged.step} ends the hold`);
    assert.ok(measuredRefreshLapsMs(rows).includes(20 * MIN), `${merged.step} settles the lap`);
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}verdict-merged-lap-`));
    try {
      const path = join(dir, "ledger.ndjson");
      const noise = Array.from({ length: 400 }, (_, n) => ({ step: "ci.polling", run_id: `noise-${n}`, detail: "x".repeat(120) }));
      writeFileSync(path, [...rows, ...noise].map((r) => JSON.stringify(r)).join("\n") + "\n");
      assert.equal(rotateLedger(path, { ceilingBytes: 40_000, now: () => new Date(NOW) }).rotated, true, "setup: the file rotated");
      const kept = readLedgerLines(path) as Array<Record<string, unknown>>;
      assert.equal(kept.some((r) => r.step === "automerge.direct_merge_updated" && r.pr_url === HOLDER), false,
        "setup: rotation pruned the merged PR's refresh");
      assert.ok(measuredRefreshLapsMs(kept).includes(20 * MIN), `${merged.step}: rotation carries the lap`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a ledger row without a PR URL settles a lap by PR number", () => {
  const started = NOW - 2 * MIN;
  const matching = [
    hold(HOLDER, started, HOLDER_FILES),
    { ts: iso(started + MIN), step: "automerge.armed", pr_number: 22352 },
  ];
  assert.deepEqual(measuredRefreshLapsMs(matching), [MIN]);

  const malformed = [
    hold("https://github.com/craigoley/remudero/pull/not-a-number", started, HOLDER_FILES),
    { ts: iso(started + MIN), step: "automerge.armed", pr_number: 22352 },
  ];
  assert.deepEqual(measuredRefreshLapsMs(malformed), []);
});

test("a red main ends every hold, so a fix for main is never kept waiting", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const held = [...laps(OWN_FILES_HOLD_MIN_LAPS), hold(HOLDER, NOW - 30 * MIN, HOLDER_FILES)];
  assert.ok(!arm(OTHER, held, OTHER_FILES).calls.includes("mergeDirect"), "held while the holder's head progresses");
  const ledger = [...laps(OWN_FILES_HOLD_MIN_LAPS), hold(HOLDER, NOW - 30 * MIN, HOLDER_FILES),
    { ts: iso(NOW - 5 * MIN), step: "sweep.disposed", pr_url: HOLDER, pr_number: 22352, head_sha: HEAD, blocker: "base-red" }];
  const fix = arm(OTHER, ledger, OTHER_FILES);
  assert.ok(fix.calls.includes("mergeDirect"), JSON.stringify(fix.result));
  // Main's own health reading red lifts every hold at once, before the holder's refreshed head is swept.
  const red = { ts: iso(NOW - 5 * MIN), step: "main.health.observed", sha: "9a1b2c3d", state: "red" };
  const going = { ts: iso(NOW - 4 * MIN), step: "sweep.disposed", pr_url: HOLDER, head_sha: HEAD, blocker: "awaiting-ci" };
  const redMain = [...held, red, going];
  assert.equal(ownFilesHoldFor(redMain, OTHER, OTHER_FILES, NOW).mainRed, true);
  assert.ok(arm(OTHER, redMain, OTHER_FILES).calls.includes("mergeDirect"), "a red main lifts the hold");
  // Main green again: the still-unsettled hold applies again.
  const green = { ts: iso(NOW - 2 * MIN), step: "main.health.observed", sha: "9a1b2c3e", state: "green" };
  assert.equal(ownFilesHoldFor([...redMain, green], OTHER, OTHER_FILES, NOW).heldBy?.prUrl, HOLDER);
});

test("holds queue first come first served: a later holder waits, an earlier one never does", () => {
  const ledger = [...laps(OWN_FILES_HOLD_MIN_LAPS), hold(HOLDER, NOW - 30 * MIN, HOLDER_FILES),
    hold(THIRD, NOW - 20 * MIN, OTHER_FILES, "c0ffee")];
  assert.equal(ownFilesHoldFor(ledger, THIRD, OTHER_FILES, NOW).heldBy?.prUrl, HOLDER);
  assert.equal(ownFilesHoldFor(ledger, HOLDER, HOLDER_FILES, NOW).heldBy, undefined);
});

test("a silent hold expires at the measured lap quantile, and none applies before enough laps are measured", () => {
  const lap = 60;
  const ledger = [...laps(OWN_FILES_HOLD_MIN_LAPS, lap), hold(HOLDER, NOW - (lap + 1) * MIN, HOLDER_FILES)];
  assert.equal(measuredRefreshLapsMs(ledger).length, OWN_FILES_HOLD_MIN_LAPS);
  assert.equal(ownFilesHoldExpiryMs(measuredRefreshLapsMs(ledger)), lap * MIN);
  assert.equal(ownFilesHoldFor(ledger, OTHER, OTHER_FILES, NOW).heldBy, undefined, "past the measured quantile");
  const young = [...laps(OWN_FILES_HOLD_MIN_LAPS, lap), hold(HOLDER, NOW - (lap - 1) * MIN, HOLDER_FILES)];
  assert.equal(ownFilesHoldFor(young, OTHER, OTHER_FILES, NOW).heldBy?.prUrl, HOLDER);
  const thin = [...laps(OWN_FILES_HOLD_MIN_LAPS - 1, lap), hold(HOLDER, NOW - 10 * MIN, HOLDER_FILES)];
  assert.equal(ownFilesHoldFor(thin, OTHER, OTHER_FILES, NOW).heldBy, undefined);
  assert.equal(OWN_FILES_HOLD_MIN_LAPS, Math.ceil(1 / (1 - OWN_FILES_HOLD_QUANTILE)));
});

test("with no live hold the merge reads no file list", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { calls } = arm(OTHER, laps(OWN_FILES_HOLD_MIN_LAPS), OTHER_FILES);
  assert.ok(calls.includes("mergeDirect"));
  // behindBy 2: the own-file rule reads the files before the arm and again before the direct merge; the hold check adds none.
  assert.equal(calls.filter((c) => c === "readOwnFiles").length, 2);
});
