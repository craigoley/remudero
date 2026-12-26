/**
 * A sweep pass checks the ledger archives' bytes off the loop before it asks for the terminal-head stand-down.
 *
 * The stand-down is synchronous, and the first one a process answers verifies every archive. OBSERVED 2026-12-26 on core:
 * seven minutes after a boot, one stall of the daemon's loop spent 17.5 s in the ledger reader inside a pass.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { rotateLedger } from "#src/lib/ledger.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const UNREAD = "terminal uncreditable head history is unreadable";
const ESCALATED = "terminal uncreditable head already escalated for this PR@head (sweep.fix.uncreditable_head_escalated)";
const childFlag = "--hashes-ahead-child";
const pr = (prNumber: number): OpenPrView => ({ prNumber, headSha: `sha-${prNumber}` }) as OpenPrView;
const terminal = (prNumber: number) => ({ step: "sweep.fix.uncreditable_head", pr_number: prNumber, head_sha: `sha-${prNumber}`, head: "foreign/fix",
  reason: "not_a_run_branch", terminal: true, repair_task_id: "W1-T1", cause: "review" });
const escalated = (prNumber: number) => ({ step: "sweep.fix.uncreditable_head_escalated", pr_number: prNumber, head_sha: `sha-${prNumber}` });

function effectsFor(root: string, ledgerPath: string) {
  return buildSweepEffects({ owner: "acme", repo: "scratch", config: { root } as never, ledgerPath, runId: "SWEEP-hash-ahead",
    plan: { tasks: [], byId: new Map() }, log: () => {}, policy: DEFAULT_SWEEP_POLICY });
}

/** Records every archive read synchronously until `stop`. */
function recordReads(): { reads: string[]; stop(): void } {
  const read = fs.readFileSync;
  const reads: string[] = [];
  fs.readFileSync = new Proxy(read, { apply(target, receiver, args) {
    if (typeof args[0] === "string" && /^ledger\..+\.ndjson(\.gz)?$/.test(basename(args[0]))) reads.push(basename(args[0]));
    return Reflect.apply(target, receiver, args);
  } });
  syncBuiltinESMExports();
  return { reads, stop: () => {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  } };
}

/** The archives read synchronously while `act` runs. */
async function syncReads<T>(act: () => Promise<T> | T): Promise<{ value: T; reads: string[] }> {
  const { reads, stop } = recordReads();
  try {
    return { value: await act(), reads };
  } finally {
    stop();
  }
}

function readsDuring<T>(act: () => T): { value: T; reads: string[] } {
  const { reads, stop } = recordReads();
  try {
    return { value: act(), reads };
  } finally {
    stop();
  }
}

/** A state directory whose shared snapshot an earlier process has published. */
function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "hash-ahead");
  const ledger = writeLedger([], { dir: join(root, "state"), rotations: [
    { at: "2026-11-01T00:00:00.000Z", gz: true, rows: [terminal(1), escalated(1)] },
    { at: "2026-11-02T00:00:00.000Z", gz: true, rows: [terminal(2)] },
    { at: "2026-11-03T00:00:00.000Z", gz: true, rows: [escalated(2)] },
  ] });
  assert.equal(effectsFor(root, ledger.path).terminalFixStandDown!(pr(1)), ESCALATED);
  return { root, ledgerPath: ledger.path, damaged: join(ledger.dir, "ledger.2026-11-02T00-00-00-000Z.ndjson.gz") };
}

/** What a fresh process, as after a boot, answers and reads on the loop once the history has been readied. */
function freshProcess(root: string, ledgerPath: string, mode: string, archive: string): { answers: Array<string | null>; reads: string[] } {
  const child = spawnSync(process.execPath, ["--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", fileURLToPath(import.meta.url),
    childFlag, root, ledgerPath, mode, archive], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000, env: { ...process.env, NODE_V8_COVERAGE: "" } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as { answers: Array<string | null>; reads: string[] };
}

if (process.argv[2] === childFlag) {
  const [root, ledgerPath, mode, archive] = process.argv.slice(3) as [string, string, string, string];
  const effects = effectsFor(root, ledgerPath);
  const real = fs.promises.readFile;
  if (mode === "unreadable-ahead") {
    fs.promises.readFile = (async (path: string) => {
      if (path === archive) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return real(path);
    }) as typeof fs.promises.readFile;
  }
  const ahead = await syncReads(() => Promise.all([effects.readyTerminalFixHistory!(), effects.readyTerminalFixHistory!()]));
  if (mode === "changed-after") appendFileSync(archive, Buffer.from([0]));
  const asked = await syncReads(() => [1, 2, 3].map((n) => effects.terminalFixStandDown!(pr(n)) ?? null));
  process.stdout.write(JSON.stringify({ answers: asked.value, reads: [...ahead.reads, ...asked.reads] }));
} else {
  test("a fresh process asks for the stand-down without reading an archive on its loop", (t) => {
    const { root, ledgerPath, damaged } = fixture(t);
    assert.deepEqual(freshProcess(root, ledgerPath, "clean", damaged), { answers: [ESCALATED, ESCALATED, null], reads: [] });
  });

  test("an archive that cannot be vouched for ahead is still read and judged by the stand-down itself", (t) => {
    const { root, ledgerPath, damaged } = fixture(t);
    const unread = freshProcess(root, ledgerPath, "unreadable-ahead", damaged);
    assert.deepEqual(unread.answers, [ESCALATED, ESCALATED, null]);
    assert.deepEqual([...new Set(unread.reads)], [basename(damaged)], "only the archive that could not be read ahead is read again");

    const changed = freshProcess(root, ledgerPath, "changed-after", damaged);
    assert.deepEqual([...new Set(changed.reads)], [basename(damaged)], "a hash of the earlier bytes does not vouch for changed ones");

    // Same size and times, other bytes: the snapshot's fingerprint no longer matches.
    const bytes = readFileSync(damaged);
    const stat = fs.statSync(damaged);
    bytes[bytes.length - 6] = bytes[bytes.length - 6]! ^ 1;
    writeFileSync(damaged, bytes);
    fs.utimesSync(damaged, stat.atime, stat.mtime);
    assert.deepEqual(freshProcess(root, ledgerPath, "clean", damaged).answers, [UNREAD, UNREAD, UNREAD]);
  });

  const blocked = (prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView => ({ prNumber, prUrl: `url/${prNumber}`, taskId: `W1-T${prNumber}`,
    reviewState: "failure", checksState: "green", priorStrikes: 0, lastActivityAt: "2026-07-19T12:00:00Z", headSha: `sha-${prNumber}`, autoMergeArmed: false,
    unmetCriteria: [{ claim: "a claim", proof: "unit test: x", met: false, reason: "not done", proof_exec: "executed_fail" }], ...over }) as OpenPrView;
  const conflicted = (prNumber: number): OpenPrView => blocked(prNumber, { reviewState: "pending", checksState: "pending", unmetCriteria: [],
    mergeState: "dirty", headRefName: `run-W1-T${prNumber}-1789468055864`,
    mergeConflict: { files: [{ path: "src/x.ts", oursDeleted: 0, theirsDeleted: 0 }], oursLog: "a ours", theirsLog: "b theirs" } });

  test("a pass readies the history before each stand-down it asks for, also after an ordinary rotation", async (t) => {
    const { root, ledgerPath } = fixture(t);
    const effects = effectsFor(root, ledgerPath);
    const asked: Array<{ pr: number; answer: string | undefined; archivesReadOnTheLoop: string[] }> = [];
    /** What a size-triggered rotation does: the live rows move into a new archive. */
    const rotate = (prNumber: number): void => {
      appendFileSync(ledgerPath, [terminal(prNumber), escalated(prNumber)].map((row) => `${JSON.stringify(row)}\n`).join(""));
      const rotated = rotateLedger(ledgerPath, { ceilingBytes: 1, smoothingWindowMs: 0 });
      assert.equal(rotated.rotated, true);
    };
    const deps = {
      ledgerPath, runId: "SWEEP-hash-ahead", log: () => {}, now: () => Date.parse("2026-07-29T18:00:00Z"),
      arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => assert.fail("an escalated head is never dispatched"),
      readyTerminalFixHistory: effects.readyTerminalFixHistory,
      terminalFixStandDown: (view: OpenPrView) => {
        const { value, reads } = readsDuring(() => effects.terminalFixStandDown!(view));
        asked.push({ pr: view.prNumber, answer: value, archivesReadOnTheLoop: reads });
        if (view.prNumber === 4) rotate(5); // The ledger may rotate between two questions of one pass.
        return value;
      },
    } as unknown as SweepDeps;

    await runSweep([blocked(1)], deps, DEFAULT_SWEEP_POLICY);
    rotate(4);
    await runSweep([blocked(4), conflicted(5)], deps, DEFAULT_SWEEP_POLICY);

    assert.deepEqual(asked, [1, 4, 5].map((n) => ({ pr: n, answer: ESCALATED, archivesReadOnTheLoop: [] })));
  });
}
