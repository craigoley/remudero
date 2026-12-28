/**
 * A fix child checks the ledger archives' bytes on a thread beside its rechecks, so its dispatch does not wait for them.
 *
 * A new process must hash every archive before it may trust the terminal-head history (W1-T14386). MEASURED 2026-12-28 on core,
 * over 14 fix children: that took about 25 s of the main thread each, between the rechecks and the head lookup.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { Config } from "#src/lib/config.js";
import { fileDigestsOnThread } from "#src/lib/file-digests.js";
import type { SharedPauseGitDeps } from "#src/lib/fleet-control.js";
import { loadPlan } from "#src/lib/plan.js";
import { riskJudgePlanContextDigestFor } from "#src/lib/risk-judge.js";
import { buildFixDispatchEnvelope, buildSweepEffects, DEFAULT_SWEEP_POLICY, type OpenPrView } from "#src/lib/sweep.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runDetachedWork } from "#test/helpers/run-task-test.js";

const UNREAD = "terminal uncreditable head history is unreadable";
const ESCALATED = "terminal uncreditable head already escalated for this PR@head (sweep.fix.uncreditable_head_escalated)";
const childFlag = "--fix-child";
const TASK = "W1-T1";
const HEAD = "1342700000";
const pr = { prNumber: 7, prUrl: "https://github.com/craigoley/remudero/pull/7", taskId: TASK, reviewState: "failure", checksState: "green",
  unmetCriteria: [], priorStrikes: 0, headSha: HEAD, headRefName: `run-${TASK}-1794931694000`, autoMergeArmed: false } as unknown as OpenPrView;
const terminal = { step: "sweep.fix.uncreditable_head", pr_number: 7, head_sha: HEAD, head: "foreign/fix", reason: "not_a_run_branch", terminal: true,
  repair_task_id: TASK, cause: "review" };
const escalated = { step: "sweep.fix.uncreditable_head_escalated", pr_number: 7, head_sha: HEAD };

const standDownOf = (root: string): string | undefined => buildSweepEffects({ owner: "craigoley", repo: "remudero", config: { root } as never,
  ledgerPath: join(root, "state", "ledger.ndjson"), runId: "FIX-history", plan: { tasks: [], byId: new Map() }, log: () => {},
  policy: DEFAULT_SWEEP_POLICY }).terminalFixStandDown!(pr);

interface ChildReport { answer: string | null; reads: string[]; stages: string[]; outcome: string; dispatched: boolean }

/** One fix child in a process of its own, as in production, and the archives its main thread read before the dispatch answered. */
function fixChild(root: string, mode: string): ChildReport {
  const child = spawnSync(process.execPath, ["--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", fileURLToPath(import.meta.url),
    childFlag, root, mode], { cwd: REPO_ROOT, encoding: "utf8", timeout: 90_000, env: { ...process.env, NODE_V8_COVERAGE: "", NODE_TEST_CONTEXT: undefined } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as ChildReport;
}

async function runAsChild(root: string, mode: string): Promise<ChildReport> {
  const planPath = join(root, "tasks.yaml");
  const envelope = buildFixDispatchEnvelope(pr, { unmetCriteria: [] }, { fixKey: `${TASK}@${HEAD}`, decidedAtMs: 1,
    planContextDigest: riskJudgePlanContextDigestFor(loadPlan(planPath))({ taskId: TASK }) });
  const report: ChildReport = { answer: null, reads: [], stages: [], outcome: "ran", dispatched: false };
  const git: SharedPauseGitDeps = { run: () => assert.fail("no synchronous network read"), runAsync: async () => ({ status: 0, stdout: "" }),
    mintAnchor: () => assert.fail("a read never writes a PAUSE anchor") };
  const real = fs.readFileSync;
  fs.readFileSync = new Proxy(real, { apply(target, receiver, args) {
    if (typeof args[0] === "string" && /^ledger\..+\.ndjson\.gz$/.test(basename(args[0]))) report.reads.push(basename(args[0]));
    return Reflect.apply(target, receiver, args);
  } });
  syncBuiltinESMExports();
  await runDetachedWork({ kind: "fix-dispatch", prNumber: pr.prNumber, headSha: HEAD, inputs: { envelope } }, { taskId: TASK, runId: "FIX-history" }, {
    config: { root, claudeBin: "/bin/true" } as Config, planPath, sharedPauseGit: git,
    log: (step, extra) => { if (step === "sweep.fix.prepare_timing") report.stages.push(String(extra?.stage)); },
    github: fakeGitHub(), planSnapshot: () => ({ plan: loadPlan(planPath), staleDispatch: false }),
    readPr: async () => ({ state: "OPEN", mergedAt: null, headRefOid: mode === "head-moved" ? "f00dfacecc" : HEAD }),
    claimFixAdmission: () => ({ admitted: true as const }),
    // The real effects answer the history question the real dispatch asks first; the rest of a round is not this test's subject.
    buildEffects: ((args: Parameters<typeof buildSweepEffects>[0]) => {
      const effects = buildSweepEffects(args);
      return { dispatchFix: async () => {
        report.dispatched = true;
        report.answer = effects.terminalFixStandDown!(pr) ?? null;
      } };
    }) as unknown as typeof buildSweepEffects,
  }).catch((error: unknown) => { report.outcome = String((error as Error).message); }).finally(() => {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  });
  return report;
}

if (process.argv[2] === childFlag) {
  const [root, mode] = process.argv.slice(3) as [string, string];
  const report = await runAsChild(root, mode);
  process.stdout.write(JSON.stringify(report));
} else {
  /** A fleet root whose shared history snapshot an earlier process has published: this one, unless the test takes the child's part. */
  const fixture = (t: TestContext, publish = (root: string) => standDownOf(root)) => {
    const { dir: root } = ownedFixtureDir(t, "fix-history");
    const ledger = writeLedger([], { dir: join(root, "state"), rotations: [
      { at: "2026-11-01T00:00:00.000Z", gz: true, rows: [terminal] },
      { at: "2026-11-02T00:00:00.000Z", gz: true, rows: [escalated] },
    ] });
    writeFileSync(join(root, "tasks.yaml"), JSON.stringify([{ id: TASK, title: "a fix", repo: "remudero", type: "implement", verify: "auto",
      depends_on: [], status: "queued", files: ["src/lib/sweep.ts"], design: "a fix" }]));
    assert.equal(publish(root), ESCALATED);
    return { root, archive: join(ledger.dir, "ledger.2026-11-02T00-00-00-000Z.ndjson.gz") };
  };

  test("a fix child reaches its dispatch with every ledger archive already checked off its main thread", (t) => {
    const { root } = fixture(t);
    const child = fixChild(root, "clean");
    assert.equal(child.outcome, "ran");
    assert.deepEqual({ answer: child.answer, reads: child.reads }, { answer: ESCALATED, reads: [] });
    assert.equal(child.stages.at(-1), "child-ledger-history", "what is left of the check is timed, last before the dispatch");
  });

  test("an archive whose bytes the thread finds changed still holds the fix child's dispatch", (t) => {
    const { root, archive } = fixture(t);
    // Same size and times, other bytes: only a hash of the archive itself can tell.
    const bytes = readFileSync(archive);
    const stat = fs.statSync(archive);
    bytes[bytes.length - 6] = bytes[bytes.length - 6]! ^ 1;
    writeFileSync(archive, bytes);
    fs.utimesSync(archive, stat.atime, stat.mtime);
    const child = fixChild(root, "clean");
    assert.equal(child.answer, UNREAD);
    assert.ok(child.reads.includes(basename(archive)), "the stand-down reads the archive the thread could not vouch for");
    assert.deepEqual(child.stages.at(-1), "child-ledger-history");
  });

  test("a process that never read the ledger archives has them checked on a thread before it dispatches", async (t) => {
    const { root } = fixture(t, (dir) => fixChild(dir, "clean").answer ?? undefined);
    const own = await runAsChild(root, "clean");
    assert.deepEqual({ outcome: own.outcome, answer: own.answer, reads: own.reads }, { outcome: "ran", answer: ESCALATED, reads: [] });
  });

  test("a fix child refused by its rechecks ends without waiting for the archives", (t) => {
    const child = fixChild(fixture(t).root, "head-moved");
    assert.match(child.outcome, /the PR head moved/);
    assert.equal(child.dispatched, false);
    assert.ok(!child.stages.includes("child-ledger-history"));
  });

  test("a digest thread that cannot start answers with no digest instead of failing its caller", async () => {
    // A value no thread can be handed makes `new Worker` throw, as it does when the host can start no more threads.
    const unsendable = [(() => {}) as unknown as string];
    assert.equal((await fileDigestsOnThread(unsendable)).size, 0);
  });

  test("the digest thread hashes what it can read, names nothing else, and stops when aborted", async (t) => {
    const { dir } = ownedFixtureDir(t, "file-digests");
    const large = join(dir, "large");
    const empty = join(dir, "empty");
    const bytes = Buffer.alloc((1 << 20) + 17, "a line of a ledger\n");
    writeFileSync(large, bytes);
    writeFileSync(empty, "");
    const sha = (of: Buffer | string) => createHash("sha256").update(of).digest("hex");
    assert.deepEqual([...await fileDigestsOnThread([large, join(dir, "missing"), dir, empty])], [[large, sha(bytes)], [empty, sha("")]]);
    assert.equal((await fileDigestsOnThread([])).size, 0);
    assert.equal((await fileDigestsOnThread([large], AbortSignal.abort())).size, 0);

    const stopped = new AbortController();
    const names = Array.from({ length: 1_500 }, (_, at) => `${dir}/${"./".repeat(at)}large`);
    const many = fileDigestsOnThread(names, stopped.signal);
    stopped.abort();
    assert.ok((await many).size < names.length, "an aborted thread ends before it has hashed every file");
  });
}
