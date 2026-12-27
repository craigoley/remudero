// test/branch-prune.test.ts — W1-T3020: the reaper's executing half.
//
// The dry run (W1-T447) classified 143 deletable branches on the live repo and deleted none, by a
// design decision this does NOT reverse: the fleet still never holds the delete. What changes is
// that the operator gets one command instead of a hand sweep, and every removal prints the line
// that puts the branch back.
//
// WHAT THESE TESTS PIN, in order of how badly each would hurt if it broke: that the prune deletes
// EXACTLY the manifest it is handed and never re-derives a classification (a deleter that widened
// its own set could disagree with the report the operator just read); that a branch whose sha will
// not resolve is skipped rather than deleted, because a restore line is the only thing making this
// reversible; that a failing push reports every name in its chunk as SURVIVING rather than
// guessing; and that chunking confines a failure instead of losing every deletion to one bad ref.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { pruneDeletableBranches, type BranchManifestEntry } from "#src/lib/branch-reaper.js";
import { loadPolicy } from "#src/lib/policy.js";
import { reapBranchesCommandAsync, runAutomaticBranchReapRung } from "#src/run-task.js";
import type { Config } from "#src/lib/config.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function entries(...names: string[]): BranchManifestEntry[] {
  return names.map((name, i) => ({ name, sha: `${String(i).repeat(40)}`.slice(0, 40), reason: "merged" }));
}

/** Records every argv it is handed, so a test asserts on what was ACTUALLY pushed. */
function recordingExec(fail: (names: string[]) => string | undefined = () => undefined) {
  const calls: string[][] = [];
  const exec = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    const names = args.slice(3); // git push origin --delete <names...>
    const err = fail(names);
    if (err) throw new Error(err);
    return "";
  };
  return { exec, calls };
}

test("W1-T3020: the prune deletes exactly the manifest it is given, and pushes those names and no others", () => {
  const manifest = entries("run-W1-T1-1", "run-W1-T2-2", "fix/old-thing");
  const rec = recordingExec();

  const outcome = pruneDeletableBranches(manifest, rec.exec);

  assert.deepEqual(outcome.deleted, ["run-W1-T1-1", "run-W1-T2-2", "fix/old-thing"]);
  assert.deepEqual(outcome.skipped, []);
  assert.deepEqual(outcome.failed, []);
  assert.equal(rec.calls.length, 1, "three names under the chunk size must be one push");
  assert.deepEqual(rec.calls[0], ["git", "push", "origin", "--delete", "run-W1-T1-1", "run-W1-T2-2", "fix/old-thing"]);
});

test("W1-T3020: a branch whose sha did not resolve is skipped with its reason, never deleted", () => {
  const manifest: BranchManifestEntry[] = [
    { name: "resolvable", sha: "a".repeat(40), reason: "merged" },
    { name: "vanished-mid-run", sha: "unknown", reason: "merged" },
    { name: "empty-sha", sha: "", reason: "merged" },
  ];
  const rec = recordingExec();

  const outcome = pruneDeletableBranches(manifest, rec.exec);

  assert.deepEqual(outcome.deleted, ["resolvable"], "only the branch with a restore line may be deleted");
  assert.deepEqual(
    outcome.skipped.map((s) => s.name).sort(),
    ["empty-sha", "vanished-mid-run"],
    "both unresolvable shapes must be skipped",
  );
  for (const s of outcome.skipped) assert.match(s.reason, /reversible/, "each skip must say why");
  assert.deepEqual(
    rec.calls[0].slice(4),
    ["resolvable"],
    "an unresolvable branch must not even appear in the push argv",
  );
});

test("W1-T3020: a failed push reports every name in its chunk as still on origin, and none as deleted", () => {
  const manifest = entries("a", "b", "c");
  const rec = recordingExec(() => "remote rejected");

  const outcome = pruneDeletableBranches(manifest, rec.exec);

  assert.deepEqual(outcome.deleted, [], "a rejected push must claim no deletions");
  assert.equal(outcome.failed.length, 1);
  assert.deepEqual([...outcome.failed[0].names], ["a", "b", "c"], "the whole chunk survives, so name all of it");
  assert.match(outcome.failed[0].error, /remote rejected/, "the push's own error must reach the report");
});

test("W1-T3020: chunking confines a failure — one bad ref loses its own chunk, not every deletion", () => {
  const manifest = entries("a", "b", "c", "d", "e");
  // Fail only the chunk containing "c".
  const rec = recordingExec((names) => (names.includes("c") ? "bad ref c" : undefined));

  const outcome = pruneDeletableBranches(manifest, rec.exec, { chunkSize: 2 });

  assert.equal(rec.calls.length, 3, "five names at chunkSize 2 must be three pushes");
  assert.deepEqual(outcome.deleted, ["a", "b", "e"], "the healthy chunks must still delete");
  assert.deepEqual([...outcome.failed[0].names], ["c", "d"], "only the failing chunk's names survive");
});

test("W1-T3020: an empty manifest is a no-op that pushes nothing at all", () => {
  const rec = recordingExec();
  const outcome = pruneDeletableBranches([], rec.exec);
  assert.deepEqual(outcome, { deleted: [], skipped: [], failed: [] });
  assert.equal(rec.calls.length, 0, "nothing to delete must mean no push, not an empty --delete");
});

test("W1-T3020: the prune has one shared automatic full-sweep adapter", async () => {
  const { execFileSync } = await import("node:child_process");
  const hits = execFileSync("git", ["grep", "-l", "pruneDeletableBranches", "--", "src/"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(
    hits.sort(),
    ["src/lib/branch-reaper.ts", "src/run-task.ts"],
    "the CLI and daemon adapter must share the one manifest deleter; a second implementation would create a divergent delete policy",
  );
});

// ── the fold that decides whether a REF is live (W1-T3020) ──────────────────────────────────────

/*
 * FOUND BY CROSS-CHECKING THE DELETE SET AGAINST OPEN PR HEADS BEFORE RUNNING THE PRUNE, not by
 * reading the code: two branches sat in `plan.deletable` while carrying an OPEN pull request.
 * `foldPrState` ordered merged above open, which is correct for a name used once and wrong for a
 * REUSED one — `claude/resolve-p27-findings-rnvu61` carries ten merged PRs and one open, and the
 * merged rows won. The dry run had been mis-reporting those branches long before a prune existed;
 * shipping the prune is what made it matter.
 */

test("W1-T3020: an open PR on a reused branch name dominates every merged PR that name ever carried", async () => {
  const { foldPrState } = await import("#src/run-task.js");

  // The live shape: many merged rows, then the open one, in either arrival order.
  let mergedFirst: ReturnType<typeof foldPrState> | undefined;
  for (let i = 0; i < 10; i++) mergedFirst = foldPrState(mergedFirst, "closed", "true");
  assert.equal(foldPrState(mergedFirst, "open", "false"), "open", "an open PR must survive ten merged ones");

  let openFirst: ReturnType<typeof foldPrState> | undefined = foldPrState(undefined, "open", "false");
  for (let i = 0; i < 10; i++) openFirst = foldPrState(openFirst, "closed", "true");
  assert.equal(openFirst, "open", "and must not be downgraded by merged rows arriving after it");
});

test("W1-T3020: merged still beats closed, so the fold did not simply become 'last row wins'", () => {
  assert.equal(foldPrStateSync(undefined, "closed", "true"), "merged");
  assert.equal(foldPrStateSync(foldPrStateSync(undefined, "closed", "true"), "closed", "false"), "merged");
  assert.equal(foldPrStateSync(foldPrStateSync(undefined, "closed", "false"), "closed", "true"), "merged");
  assert.equal(foldPrStateSync(undefined, "closed", "false"), "closed");
});

// Imported eagerly for the synchronous test above; the async import in the first test proves the
// symbol is reachable from the CLI module itself rather than only through this alias.
import { foldPrState as foldPrStateSync } from "#src/run-task.js";

// ── the active-branch screen (W1-T3020) ─────────────────────────────────────────────────────────

import { withholdActiveBranches, NO_PR_EVIDENCE_REASONS } from "#src/lib/branch-reaper.js";

const HOUR = 3600_000;
function m(name: string, reason: string): BranchManifestEntry {
  return { name, sha: "a".repeat(40), reason };
}

test("W1-T3020: a head with an open PR right now is withheld whatever the classification said", () => {
  const manifest = [m("run-W1-T1-1", "merged"), m("reused-name", "merged"), m("plain", "closed_unmerged")];
  const screen = withholdActiveBranches(manifest, new Set(["reused-name"]), () => 90 * 24 * HOUR);

  assert.deepEqual(screen.proceed.map((e) => e.name), ["run-W1-T1-1", "plain"]);
  assert.deepEqual(screen.withheld.map((w) => w.name), ["reused-name"]);
  assert.match(screen.withheld[0].reason, /open pull request/);
});

test("W1-T3020: a no-PR-evidence branch younger than the bound is withheld — the just-started worker case", () => {
  for (const reason of NO_PR_EVIDENCE_REASONS) {
    const screen = withholdActiveBranches([m("run-W1-T9-fresh", reason)], new Set(), () => 2 * HOUR);
    assert.deepEqual(screen.proceed, [], `'${reason}' with a 2h-old tip must not be deleted`);
    assert.match(screen.withheld[0].reason, /no pull request/);
    assert.match(screen.withheld[0].reason, /2h old/);
  }
});

test("W1-T3020: the same branch passes once its tip is older than the bound", () => {
  const screen = withholdActiveBranches([m("run-W1-T9-old", "tip_in_main")], new Set(), () => 30 * 24 * HOUR);
  assert.deepEqual(screen.proceed.map((e) => e.name), ["run-W1-T9-old"]);
  assert.deepEqual(screen.withheld, []);
});

test("W1-T3020: an unreadable tip age withholds rather than deletes — unknown is not 'old enough'", () => {
  const screen = withholdActiveBranches([m("run-W1-T9-unknown", "patch_id_equivalent")], new Set(), () => undefined);
  assert.deepEqual(screen.proceed, []);
  assert.match(screen.withheld[0].reason, /age could not be read/);
});

test("W1-T3020: a merged or closed PR is NOT age-gated, so work finished an hour ago still prunes", () => {
  // The live shape this protects: 7 of 141 deletable had a tip newer than a day, every one with a
  // decisive PR. Age-gating those would withhold finished work for a day to no purpose.
  const manifest = [m("just-merged", "merged"), m("just-closed", "closed_unmerged"), m("squashed", "merged_squash_patch_id_differs")];
  const screen = withholdActiveBranches(manifest, new Set(), () => 1 * HOUR);
  assert.deepEqual(screen.proceed.map((e) => e.name), ["just-merged", "just-closed", "squashed"]);
  assert.deepEqual(screen.withheld, []);
});

test("W1-T3020: the screen only ever REMOVES — it can never add a branch the dry run did not offer", () => {
  const manifest = [m("a", "merged"), m("b", "tip_in_main"), m("c", "closed_unmerged")];
  const screen = withholdActiveBranches(manifest, new Set(["c"]), () => 1 * HOUR);
  const names = new Set(manifest.map((e) => e.name));
  for (const e of screen.proceed) assert.ok(names.has(e.name), "every survivor must come from the manifest");
  assert.equal(screen.proceed.length + screen.withheld.length, manifest.length, "and nothing may be lost");
});

const STALE_BRANCH = "run-SITE-T1-1700000000000";
const STALE_SHA = "b".repeat(40);
const MERGED_SHA = "c".repeat(40);
const REAP_NOW = Date.UTC(2026, 11, 27);

async function automaticPrunePass(arm: boolean | "missing" | "unreadable" | "malformed", explicit = false, prune?: boolean) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}branch-prune-policy-`));
  try {
    const policy = parse(readFileSync(join(REPO_ROOT, "plan", "policy.yaml"), "utf8"));
    assert.equal(policy.sweep.armBranchPrune.value, true, "the committed gate preserves the armed behavior");
    if (arm === "missing") delete policy.sweep.armBranchPrune;
    else policy.sweep.armBranchPrune.value = arm;
    mkdirSync(join(root, "plan"));
    const policyPath = join(root, "plan", "policy.yaml");
    if (arm !== "unreadable") writeFileSync(policyPath, stringify(policy));
    if (typeof arm === "boolean") assert.equal(loadPolicy(policyPath).values.sweep.armBranchPrune, arm);
    const ledgerPath = join(root, "ledger.ndjson");
    const calls: string[][] = [];
    const logs: Array<{ step: string; [key: string]: unknown }> = [];
    const tips = [["main", "a".repeat(40)], ["finished-feature", MERGED_SHA], [STALE_BRANCH, STALE_SHA]];
    const exec = (cmd: string, args: string[]): string => {
      calls.push([cmd, ...args]);
      if (cmd === "gh") return args[1]?.includes("state=all")
        ? `finished-feature\tclosed\ttrue\t${MERGED_SHA}\n` : "";
      if (args[0] === "ls-remote") return args.includes("refs/rmd-dispatch/*") ? ""
        : tips.map(([name, sha]) => `${sha}\trefs/heads/${name}`).join("\n");
      if (args[0] === "for-each-ref") return args.includes("--merged=origin/main") ? "origin/main\norigin/finished-feature\n"
        : args.at(-1) === "refs/rmd-branch-reap/pulls" ? ""
        : tips.map(([name, sha]) => `origin/${name}\t${sha}\t${(REAP_NOW - 30 * 86400_000) / 1000}`).join("\n");
      if (args[0] === "grep") throw Object.assign(new Error("no source match"), { status: 1 });
      if (args[0] === "merge-base") throw Object.assign(new Error("not in main"), { status: 1 });
      if (args[0] === "rev-parse") return `${args.at(-1)?.includes(STALE_BRANCH) ? STALE_SHA : MERGED_SHA}\n`;
      if (args[0] === "log") return `${(REAP_NOW - 30 * 86400_000) / 1000}\n`;
      return "";
    };
    const opts = { root, exec, clock: { now: () => REAP_NOW }, plan: () => ({ tasks: [{ id: "SITE-T1" }] }) as never };
    if (explicit) {
      await reapBranchesCommandAsync(["--prune", "--archive-stale"], {
        ...opts, ownerRepo: { owner: "target-owner", repo: "target-repo" }, ledgerPath, quiet: true,
      });
    } else {
      await runAutomaticBranchReapRung("target-owner", "target-repo", { root } as Config, ledgerPath, "SWEEP-POLICY",
        (step, extra) => logs.push({ step, ...extra }), {}, { ...opts, prune });
    }
    const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return { pushes: calls.filter((call) => call[1] === "push"), rows, logs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("an unarmed automatic branch reap runs as a dry run and issues no push --delete", async () => {
  for (const arm of [false, "missing", "unreadable", "malformed"] as const) {
    const result = await automaticPrunePass(arm, false, true);
    assert.deepEqual(result.pushes, [], `${arm}: no deletion or archive push even with prune requested`);
    const started = result.logs.find((row) => row.step === "branch_reap.sweep.started");
    assert.equal(started?.mode, "dry-run");
    if (arm === "unreadable" || arm === "malformed") assert.equal(typeof started?.policy_error, "string");
    assert.equal(result.rows.find((row) => row.step === "branch_reap.dry_run")?.deletable, 1,
      "a positive control: the classifier found a branch that the armed pass deletes");
  }
});

test("an armed automatic branch reap prunes and archives the same branches as before", async () => {
  const automatic = await automaticPrunePass(true);
  const explicit = await automaticPrunePass(false, true);
  assert.deepEqual(automatic.pushes, explicit.pushes, "the automatic passes equal the unchanged explicit command, even when its policy is off");
  assert.deepEqual(automatic.pushes, [
    ["git", "push", "--atomic", `--force-with-lease=refs/heads/${STALE_BRANCH}:${STALE_SHA}`, "origin",
      `${STALE_SHA}:refs/rmd-recovery/reaped/${STALE_BRANCH}/${STALE_SHA}`, `:refs/heads/${STALE_BRANCH}`],
    ["git", "push", "origin", "--delete", "finished-feature"],
  ]);
  assert.equal(automatic.logs.find((row) => row.step === "branch_reap.sweep.started")?.mode, "prune");
  assert.equal(automatic.rows.find((row) => row.step === "branch_reap.hygiene_archived")?.archived[0].name, STALE_BRANCH);
  assert.deepEqual((await automaticPrunePass(true, false, false)).pushes, [], "the existing dry-run override still wins");
});

test("an unarmed automatic branch reap ledgers branch_reap.hygiene_shadow and pushes nothing", async () => {
  const result = await automaticPrunePass(false);
  assert.deepEqual(result.pushes, []);
  const shadow = result.rows.find((row) => row.step === "branch_reap.hygiene_shadow");
  assert.equal(shadow?.mode, "shadow");
  assert.equal(shadow?.would_reap, 1, "the stale branch would be archived if armed");
  assert.deepEqual(shadow?.candidates.map((candidate: { name: string }) => candidate.name), [STALE_BRANCH]);
  assert.equal(result.rows.some((row) => row.step === "branch_reap.hygiene_archived" || row.step === "branch_reap.pruned"), false);
});
