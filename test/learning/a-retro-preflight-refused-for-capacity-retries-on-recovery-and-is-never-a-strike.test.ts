import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { configPath, loadConfig } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { claimRetroAttempt } from "#src/lib/recycle-yield.js";
import { decideRetroPublicationEscalation, saveMarker } from "#src/lib/retro.js";
import {
  runRetroPrepublishPreflight, type RetroPrepublishCommandResult, type RunRetroPrepublishPreflightOptions,
} from "#src/lib/retro-preflight.js";
import { TEST_SLOT_PARENT_ENV, TEST_SLOTS_ENV } from "#src/lib/test-slot.js";
import { testSlotQueueDir } from "#src/lib/test-slot-queue.js";
import { withTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildRetroDaemonHooks, retroAttemptPath, retroCommand, retroTriggerCheck } from "#test/helpers/run-task-test.js";

const pass = { status: 0, signal: null, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
const fail = { status: 1, signal: null, stdout: "not ok 1 - a broken assertion\n# tests 1\n# fail 1\n", stderr: "" };

function preflightFixture(t: TestContext, root: string) {
  setProcessEnv(t, { [TEST_SLOTS_ENV]: undefined, [TEST_SLOT_PARENT_ENV]: undefined });
  const dir = join(root, "slots");
  mkdirSync(dir);
  const counts = { green: 1, timedOut: 1, unusableGreen: 0, unusableTimedOut: 0 };
  writeFileSync(join(dir, "suite-admission-calibration.json"), JSON.stringify({
    schema: "rmd-suite-admission-calibration/v1",
    loadPerEffectiveCore: { line: 1.5, counts },
    psiSomeAvg10: { line: 40, counts },
  }));
  const cpuFiles = new Map([
    ["/proc/self/cgroup", "0::/\n"],
    ["/proc/self/mountinfo", "29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n"],
    ["/sys/fs/cgroup/cpu.max", "max 100000\n"],
  ]);
  let saturated = true;
  let slotNow = Date.now();
  const waitBoundMs = 5;
  const slotRows: string[] = [];
  const deps: RunRetroPrepublishPreflightOptions["deps"] = {
    changedFiles: async () => ({ unreadable: "fixture uses the broad suite list" }),
    testSlot: {
      dir, queue: true, waitBoundMs, pollMs: 1,
      clock: { now: () => slotNow, date: () => new Date(slotNow), iso: () => new Date(slotNow).toISOString() },
      log: line => {
        const { step } = JSON.parse(line);
        slotRows.push(step);
        if (step === "test_slot.waiting") slotNow += waitBoundMs;
      },
      memoryHeadroom: () => 64 * 1024 ** 3,
      load: () => ({ cores: 8, load1: saturated ? 24 : 4 }),
      cpuObservationReaders: {
        platform: "linux", allowedCpus: () => 8, cgroupNamespace: () => "cgroup:[4026531835]",
        load: () => [saturated ? 24 : 4, 0, 0],
        pressure: () => `some avg10=${saturated ? 95 : 10} avg60=0 avg300=0 total=1\n`,
        readFile: path => cpuFiles.get(path) ?? assert.fail(`unexpected CPU read of ${path}`),
      },
    },
    run: (_command, args) => {
      if (args.includes("--list-plan-reading-suites")) return { ...pass, stdout: "test/fixture.test.ts\n" };
      suiteRuns++;
      return suiteResult;
    },
  };
  let suiteRuns = 0;
  let suiteResult: RetroPrepublishCommandResult = pass;
  let repairs = 0;
  let afterRepair = () => {};
  let regenerations = 0;
  const rows: (Record<string, unknown> & { step: string; ts: string })[] = [];
  const options: RunRetroPrepublishPreflightOptions = {
    worktreePath: root, remotePrExisted: false,
    provenance: { model: "fixture", effort: "low", sessionId: "fixture" },
    deps, log: (step, extra) => rows.push({ step, ts: new Date().toISOString(), ...extra }),
    repair: async () => { repairs++; afterRepair(); },
    regenerateHarnessArtifacts: () => { regenerations++; },
  };
  return {
    dir, deps, rows, slotRows, run: () => runRetroPrepublishPreflight(options),
    rates: () => [suiteRuns, repairs, regenerations],
    recover: () => { saturated = false; },
    saturateAfterRepair: () => { afterRepair = () => { saturated = true; }; },
    suiteResult: (result: RetroPrepublishCommandResult) => { suiteResult = result; },
  };
}

test("W1-T12305 criterion 1: capacity outcome starts neither tests nor repair", async t => {
  await withTempDir("retro-capacity", async root => {
    const f = preflightFixture(t, root);
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(result.overCapacity, true);
    assert.equal(result.attempts, 0);
    assert.equal(result.repaired, false);
    assert.deepEqual(f.rates(), [0, 0, 0]);
    assert.deepEqual(f.slotRows.filter(step => step === "test_slot.waiting" || step === "test_slot.over_capacity"),
      ["test_slot.waiting", "test_slot.over_capacity"]);
    assert.equal(existsSync(testSlotQueueDir(f.dir)), false);
  });
});

test("W1-T12305 criterion 2: capacity refusal is a distinct non-strike ledger event", async t => {
  await withTempDir("retro-capacity", async root => {
    const f = preflightFixture(t, root);
    const result = await f.run();
    const capacity = f.rows.find(row => row.step === "retro.preflight_over_capacity");
    assert.ok(capacity);
    assert.equal(capacity.outcome, "over_capacity");
    assert.equal(capacity.test_slot_outcome, "over_capacity");
    assert.match(String(capacity.test_slot_note), /^NOT_RUN: OVER_CAPACITY.*load per effective core 3.*avg10 95/);
    assert.deepEqual(capacity.cpu_observation, result.readings?.cpuObservation);
    assert.equal(result.readings?.cpuObservation?.psiSome.avg10, 95);
    assert.equal(f.rows.some(row => row.step === "retro.preflight_failed"), false);
    assert.equal(decideRetroPublicationEscalation(f.rows, Date.now()).strikes, 0);
  });
});

test("W1-T12305 criterion 3: scheduled retry after recovery does not publish or count a strike", async t => {
  await withTempDir("retro-capacity-retry", async root => {
    const f = preflightFixture(t, root);
    const home = join(root, "home");
    const gh = ghShim([
      { when: "api rate_limit", stdout: "5000" },
      { when: "api user", stdout: "retro-capacity-fixture" },
      { when: "/pulls?", stdout: "[]" },
    ]);
    t.after(() => rmSync(gh.dir, { recursive: true, force: true }));
    const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
    setProcessEnv(t, {
      HOME: home, PATH: `${gh.dir}:${process.env.PATH}`,
      GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email,
    });
    const cfgPath = configPath();
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ claudeBin: "/bin/true", root, installRoot: REPO_ROOT }));
    const config = loadConfig();
    const markerPath = join(root, "state", "last-retro.json");
    saveMarker(markerPath, { ts: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), learnings_count: 0, runs_seen: 0 });
    const marker = readFileSync(markerPath, "utf8");
    const ledgerPath = join(root, "state", "ledger.ndjson");
    for (const runId of ["RETRO-prior-1", "RETRO-prior-2"]) {
      appendLedger(ledgerPath, { run_id: runId, task_id: "RETRO", step: "retro.preflight_failed", exit_class: "tests_failed" });
    }
    assert.equal(decideRetroPublicationEscalation(readLedgerLines(ledgerPath), Date.now()).escalate, true);
    const { origin, clone } = originWithClone(join(root, "repos", "remudero"), { scope: t, seed: {
      "MASTER-PLAN.md": "# MASTER-PLAN\n",
      "plan/tasks.yaml": "[]\n",
      ".remudero/mounts.yaml": readFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), "utf8"),
    } });
    const refs = () => origin.git("for-each-ref", "refs/heads");
    const before = refs();
    const github = fakeGitHub();
    const messages: string[] = [];
    t.mock.method(console, "log", (message: string) => messages.push(message));
    let exit: number | undefined;
    const retryChecked = new Error("the recovered attempt passed preflight");
    const hooks = buildRetroDaemonHooks({
      config,
      check: () => retroTriggerCheck(new Date(), {
        config,
        github: { findMergedByTrailer: () => null, headRefName: () => undefined, mergedCommits: () => [] },
      }),
      runSubprocess: async automated => {
        const retroAttempt = claimRetroAttempt(retroAttemptPath(root), process.pid);
        assert.ok(retroAttempt, "the scheduler records the attempt before launching the retro");
        exit = await retroCommand([], {
          automated, inRetroLane: true, retroAttempt, repoRoot: clone.dir, github, openPrs: () => [],
          startTokenRefresh: () => ({ armed: false }),
          spawn: async ({ cwd }) => {
            writeFileSync(join(cwd, "MASTER-PLAN.md"), "# MASTER-PLAN\n\nA retro fixture change.\n");
            clone.git("-C", cwd, "commit", "-qam", "docs(plan): record review findings");
            return workerResult({ provider: "claude" });
          },
          prepublishPreflight: async options => {
            const result = await runRetroPrepublishPreflight({ ...options, deps: f.deps });
            if (result.ok) throw retryChecked;
            return result;
          },
        });
      },
    });
    const first = await hooks.checkRetroTrigger();
    assert.ok(first?.fire);
    await withLiveWritesAllowed(() => hooks.runRetroTrigger(first));
    assert.equal(exit, 0);
    assert.equal(refs(), before);
    assert.equal(readFileSync(markerPath, "utf8"), marker);
    assert.ok(messages.some(line => /NOT_RUN: OVER_CAPACITY.*avg10 95/.test(line)));
    const ledger = readLedgerLines(ledgerPath);
    assert.equal(ledger.filter(row => row.step === "retro.preflight_over_capacity").length, 1);
    assert.equal(decideRetroPublicationEscalation(ledger, Date.now()).strikes, 2, "the seeded episode gained no strike");
    assert.equal(ledger.some(row => row.step === "retro.publication.escalated" || row.step === "retro.error"), false);
    assert.equal(gh.calls().some(call => /pr create|issue create|--method POST/.test(call)), false);

    f.recover();
    assert.equal(await hooks.checkRetroTrigger(), undefined, "clear the already-fired crossing");
    assert.equal(existsSync(retroAttemptPath(root)), false, "capacity leaves no failure backoff");
    const retry = await hooks.checkRetroTrigger();
    assert.ok(retry?.fire && retry.reason === first.reason);
    await assert.rejects(withLiveWritesAllowed(() => hooks.runRetroTrigger(retry)), retryChecked);
    assert.deepEqual(f.rates(), [1, 0, 0], "the next firing runs a suite after recovery");
  });
});

test("W1-T12305 criterion 4: genuine failures retain the existing escalation path", async t => {
  await withTempDir("retro-capacity", async root => {
    const f = preflightFixture(t, root);
    f.recover();
    f.suiteResult(fail);
    assert.deepEqual(await f.run(), { ok: false, suiteCount: 1, attempts: 2, repaired: true });
    assert.deepEqual(f.rates(), [2, 1, 1]);
    assert.deepEqual(f.rows.filter(row => row.step === "retro.preflight_failed").map(row => row.exit_class), ["tests_failed", "tests_failed"]);
    assert.equal(decideRetroPublicationEscalation(f.rows, Date.now()).escalate, true);

    f.rows.length = 0;
    f.suiteResult({ ...fail, error: Object.assign(new Error("spawn refused"), { code: "ENOENT" }) });
    assert.deepEqual(await f.run(), { ok: false, suiteCount: 1, attempts: 1, repaired: false });
    assert.deepEqual(f.rates(), [3, 1, 1], "a launch refusal still stands down");
    assert.equal(f.rows.find(row => row.step === "retro.preflight_repair_stood_down")?.exit_class, "process_spawn_failed");
    assert.equal(decideRetroPublicationEscalation(f.rows, Date.now()).strikes, 1);

    f.rows.length = 0;
    f.suiteResult(fail);
    f.saturateAfterRepair();
    const interrupted = await f.run();
    assert.equal(interrupted.overCapacity, true);
    assert.equal(interrupted.repaired, true);
    assert.equal(interrupted.attempts, 1);
    assert.deepEqual(f.rates(), [4, 2, 2]);
    assert.equal(decideRetroPublicationEscalation(f.rows, Date.now()).strikes, 1, "only the genuine failure counts");
  });
});
