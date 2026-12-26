/** @not-a-rule-suite: an integration test for sweep's two fix-owner owner checks, not a CI rule-suite or census-roster test. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, type OpenPrView } from "#src/lib/sweep.js";
import { readBoundedProcessCwdCensus, type ProcessCwdCensusDeps } from "#src/lib/process-cwd-census.js";

const OWN_NS = "pid:[4026531836]";
const FOREIGN_NS = "pid:[4026539999]";
const SHA = "0a66a11";
const BRANCH = "run-W1-T9796-1792983204646";
const pr = { prNumber: 15679, prUrl: "https://github.com/craigoley/remudero/pull/15679", taskId: "W1-T9796", headSha: SHA,
  headRefName: BRANCH } as OpenPrView;

/** The two call sites: a recorded process/branch cause probes directly; any other cause reaches the post-capture probe. */
const SITES = [
  { site: "direct", reason: "process_cwd_owner" },
  { site: "captured", reason: "registered_worktree_owner" },
] as const;

interface Fixture {
  root: string;
  ownerPath: string;
  /** Decide one site's hold with the given lock text (absent when undefined) and a process in the owner's cwd or not. */
  releases: (reason: string, lock: Record<string, unknown> | string | undefined, occupied: boolean) => boolean | Promise<boolean>;
  censusDeps: ProcessCwdCensusDeps[];
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rmd-owner-lock-census-"));
  const ownerPath = join(root, "worktrees", "sweep-W1-T9796-1792983204646");
  const inflightDir = join(root, "state", "inflight");
  mkdirSync(ownerPath, { recursive: true });
  mkdirSync(inflightDir, { recursive: true });
  const ledgerPath = join(root, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const censusDeps: ProcessCwdCensusDeps[] = [];
  let occupied = false;
  const effects = buildSweepEffects({ owner: "acme", repo: "scratch", config: { root }, ledgerPath, runId: "owner-lock",
    plan: { tasks: [], byId: new Map() }, policy: DEFAULT_SWEEP_POLICY, log: () => {}, fixBranchClaimKeyImpl: () => "owner-claim",
    // The real census over a one-process table, so the lock reader sweep supplies is what separates the answers.
    ownerProcessCwdCensusImpl: (path: string, deps: ProcessCwdCensusDeps = {}) => {
      censusDeps.push(deps);
      const pids = occupied ? ["42"] : [];
      return readBoundedProcessCwdCensus(path, { ...deps, readNextPid: () => pids.shift() ?? null,
        readCwd: () => join(path, "src"), readOwnPidNs: () => OWN_NS });
    },
    registeredOwnerRecovery: { capture: () => ({ path: ownerPath, pathState: "managed", attachmentState: "exact",
      treeState: "clean", remoteState: "exact", historyState: "unknown", claimState: "unknown", processState: "unknown",
      ageMs: 1000, localSha: SHA, remoteSha: SHA }), remove: () => {} } } as never);
  return {
    root, ownerPath, censusDeps,
    releases: (reason, lock, isOccupied) => {
      occupied = isOccupied;
      const lockPath = `${ownerPath}.lock`;
      rmSync(lockPath, { force: true });
      if (lock !== undefined) writeFileSync(lockPath, typeof lock === "string" ? lock : JSON.stringify(lock));
      return effects.fixOwnerReclaimableAtHold!(pr, { step: "sweep.fix.checkout_claim_declined", pr_number: pr.prNumber,
        head_sha: SHA, task_id: pr.taskId, branch: BRANCH, reason: "registered_worktree_owner", owner_recovery_reason: reason,
        worktree_path: ownerPath });
    },
  };
}

const lockOf = (extra: Record<string, unknown>) => ({ pid: 4242, run_id: "dead-owner", startedAt: "2026-11-03T12:00:00Z", ...extra });

test("sweep owner checks retain the hold for foreign and namespace-less owner locks", () => {
  const f = fixture();
  try {
    for (const { site, reason } of SITES) {
      assert.equal(f.releases(reason, lockOf({ pidNs: FOREIGN_NS }), false), false,
        `${site}: a lock from a foreign namespace keeps the hold though this /proc shows no process`);
      assert.equal(f.releases(reason, lockOf({ pidNs: FOREIGN_NS, containerId: "a".repeat(64) }), false), false,
        `${site}: a foreign namespace in an unseen container keeps the hold`);
      assert.equal(f.releases(reason, lockOf({}), true), false, `${site}: a namespace-less lock cannot release a visible owner process`);
      assert.equal(f.releases(reason, lockOf({ pidNs: "" }), true), false, `${site}: an empty namespace is namespace-less`);
      assert.equal(f.releases(reason, "{ not json", true), false, `${site}: a corrupt lock cannot release a visible owner process`);
    }
    assert.ok(f.censusDeps.length >= 10 && f.censusDeps.every((deps) => typeof deps.readOwnerPidNs === "function"),
      "both owner checks hand the census the owner lock reader");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("sweep owner checks keep census recovery when the owner lock is absent or same-namespace", () => {
  const f = fixture();
  try {
    for (const { site, reason } of SITES) {
      assert.equal(f.releases(reason, undefined, false), true, `${site}: no lock and a clear census releases`);
      assert.equal(f.releases(reason, undefined, true), false, `${site}: no lock and an occupied census holds`);
      assert.equal(f.releases(reason, lockOf({ pidNs: OWN_NS }), false), true, `${site}: this namespace and a clear census releases`);
      assert.equal(f.releases(reason, lockOf({ pidNs: OWN_NS }), true), false, `${site}: this namespace and an occupied census holds`);
      assert.equal(f.releases(reason, lockOf({ pidNs: FOREIGN_NS, containerId: "b".repeat(64) }), false), false,
        `${site}: a foreign namespace holds even with a clear table`);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
