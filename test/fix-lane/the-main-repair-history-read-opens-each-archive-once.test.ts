// W1-T17573. OBSERVED in source at 05f68273b7: reconcileInheritedRepairs (W1-T14416, #22891) read the main-repair
// history through ledgerRowsFor with no rotationLines store, so every pass of the main-health rung decompressed each
// archived rotation whose key manifest may hold a history step (377 of 484 archives on the fleet host). The history
// read now keeps each archived rotation's history lines in a durable line store (W1-T15628), as the stuck-state
// gardener does (W1-T15629), so a later pass opens no archive it has already read.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { decideBaseReproduction, type BaseProbeOutcome, type BaseProbeResult } from "#src/lib/base-reproduction.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerRowsFor } from "#src/lib/ledger-union.js";
import {
  buildMainHealthRung, MAIN_REPAIR_HISTORY_DIGEST_HOLDER, MAIN_REPAIR_HISTORY_STEPS, mainRepairHistoryLineDigests,
  readMainRepairHistory,
} from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import { MAIN_INHERITED_RED_STEP, restMainInheritanceReads, type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runSweep } from "#test/helpers/sweep-test.js";

const BEFORE = "a".repeat(40);
const RED = "b".repeat(40);
const FIXED = "c".repeat(40);
const HEAD = "d".repeat(40);
const chain = [HEAD, FIXED, RED, BEFORE];
const FILE = "test/example.test.ts";
const OTHER_FILE = "test/another.test.ts";
const LOG = [FILE, OTHER_FILE].map((file, i) => `not ok ${i + 1} - ${file}`).join("\n");
const FIX_PR = "https://github.com/o/r/pull/30";
const REVERT_PR = "https://github.com/o/r/pull/31";
const NOW = Date.parse("2026-12-19T12:00:00Z");
/** A whole-second mtime, so {@link scramble} can restore it exactly: a Date keeps only milliseconds. */
const STAMP = new Date(Math.floor(NOW / 1000) * 1000 - 3_600_000);

function pulled(prNumber: number, base: string, checksState: "red" | "green"): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: String(prNumber).padStart(40, "0"), headRefName: `run-W1-T${prNumber}-1`,
    currentMergeBaseSha: base, changedFiles: [`src/file-${prNumber}.ts`],
    checksState, reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW).toISOString(),
    ciFailures: checksState === "red" ? [{ name: "ci-shard (2/4)", conclusion: "FAILURE", logTail: LOG }] : [],
  };
}

/** The W1-T14416 suite's production path: the sweep hands a shared red to main repair, and the rung (with the daemon's
 *  base reproduction) writes the repair rows. Every history row below comes from those writers. */
function fixture(t: TestContext, local?: Readonly<Record<string, BaseProbeOutcome>>) {
  const { dir } = ownedFixtureDir(t, "main-repair-history");
  const ledgerPath = join(dir, "ledger.ndjson");
  const log = (step: string, fields: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: "test", task_id: "MAIN-HEALTH", step, ...fields });
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step); // ledger-read-intent: live
  const errors: unknown[] = [];
  const closes: string[] = [];
  const state: { tip: string; green?: string; waitForPrRead?: boolean } = { tip: HEAD };
  const check = (id: number, name: string, green: boolean) =>
    ({ id, name, status: green ? "completed" : "in_progress", conclusion: green ? "success" : null });
  const fetch = async (args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/o/r")) ?? "";
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha: state.tip };
    if (path.endsWith("/check-runs?per_page=100")) {
      const green = state.green === state.tip;
      return { check_runs: [check(1, "ci", green), check(2, "ci-shard (1/4)", green)] };
    }
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return {
      workflow_runs: state.green ? [{ id: 7, head_sha: state.green, name: "CI", status: "completed", conclusion: "success" }] : [],
    };
    if (path.includes("/actions/runs/7/jobs?")) return { jobs: [check(11, "ci", true), check(12, "ci-shard (1/4)", true)] };
    if (path.startsWith("repos/o/r/commits?")) {
      return chain.slice(chain.indexOf(state.tip)).map((sha) => ({
        sha, parents: [{ sha: chain[chain.indexOf(sha) + 1] }], commit: { committer: { date: new Date(NOW).toISOString() } },
      }));
    }
    const pair = /\/compare\/([a-f0-9]+)\.\.\.([a-f0-9]+)/.exec(path);
    if (pair) {
      const from = chain.indexOf(pair[1]!);
      const to = chain.indexOf(pair[2]!);
      assert.ok(from >= 0 && to >= 0, path);
      return { status: from === to ? "identical" : from > to ? "ahead" : "behind",
        merge_base_commit: { sha: chain[Math.max(from, to)] } };
    }
    if (path === `repos/o/r/commits/${RED}`) return { parents: [{ sha: BEFORE }], files: [] };
    if (/\/issues\/3[01]\/comments$/.test(path)) {
      closes.push(`https://github.com/o/r/pull/${path.split("/").at(-2)}`);
      return {};
    }
    if (/\/pulls\/3[01]$/.test(path)) {
      if (state.waitForPrRead) throw new Error("PR read temporarily unavailable");
      return { state: args.includes("state=closed") ? "closed" : "open" };
    }
    throw new Error(`unrouted: ${path}`);
  };
  const rung = buildMainHealthRung("o", "r", {
    fetch, ledgerPath, runId: "DAEMON", now: () => NOW, readRequiredChecks: () => ["ci"],
    readCiFailures: (rollup) => rollup?.map((entry) => ({ name: entry.name ?? "ci", conclusion: "FAILURE", logTail: LOG })),
    issues: { create: () => "https://github.com/o/r/issues/1", listOpen: () => [], closeWithComment: () => {} },
    log: (step, fields) => {
      if (step === "main.health.error") errors.push(fields);
      log(step, fields ?? {});
    },
    repair: {
      openFixPr: () => FIX_PR,
      openRevertPr: () => ({ refused: "unexpected revert" }),
      ...(local && { reproduceAt: (sha: string, files: readonly string[]): BaseProbeResult => {
        const outcomes = files.map((file) => ({ file, outcome: local[file] ?? "unrunnable", cached: false, duration_ms: 1 }));
        // The daemon's mainRepairLaneFor writes these same per-file results for sweep to reuse.
        log("sweep.base_reproduction", { main_sha: sha, files: outcomes, verdict: decideBaseReproduction(files, outcomes) });
        return outcomes;
      } }),
    },
  });
  const observe = async () => {
    await rung();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(errors, []);
  };
  const sweep = async (base = RED) => {
    await runSweep([pulled(10, base, "red"), pulled(11, base, "red"), pulled(12, BEFORE, "green")], {
      ledgerPath, runId: "SWEEP", now: () => NOW,
      mainInheritance: restMainInheritanceReads("o", "r", fetch),
      readMainTip: async () => state.tip,
      arm: () => {}, close: () => {}, escalate: () => {},
      dispatchFix: () => {},
    });
  };
  /** Rotate as the ledger does: the live file's rows, in order, become gzip archives named after `stamps`, and the
   *  last `keepLive` rows stay live. */
  const rotate = (stamps: readonly string[], keepLive = 0) => {
    const lines = readLedgerLines(ledgerPath); // ledger-read-intent: live
    const archived = lines.slice(0, lines.length - keepLive);
    const per = Math.ceil(archived.length / stamps.length);
    writeLedger(lines.slice(lines.length - keepLive), { dir, rotations: stamps.map((at, i) =>
      ({ at, gz: true, rows: archived.slice(i * per, (i + 1) * per) })) });
    for (const path of archives(dir)) utimesSync(path, STAMP, STAMP);
  };
  return { closes, dir, ledgerPath, log, observe, rotate, rows, state, sweep };
}

const archives = (dir: string) => readdirSync(dir).filter((name) => /^ledger\..+\.ndjson\.gz$/.test(name)).sort().map((name) => join(dir, name));
/** Same size, same mtime, unreadable bytes: a rotation that is opened now fails, and one answered from a store does not. */
function scramble(path: string): void {
  const { size, mtimeMs } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, 0x2a));
  utimesSync(path, STAMP, STAMP);
  assert.equal(statSync(path).mtimeMs, mtimeMs, "fixture: the scrambled archive keeps its mtime");
}
const storeFiles = (dir: string) => {
  try {
    return readdirSync(join(dir, "cache", "rotation-digests", MAIN_REPAIR_HISTORY_DIGEST_HOLDER)).filter((name) => name.endsWith(".lines.json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};
/** The read W1-T14416 shipped: the same steps through the keyed union with no line store. */
const uncached = async (dir: string) => {
  const read = await ledgerRowsFor(dir, { steps: [...MAIN_REPAIR_HISTORY_STEPS] }, { refuseIncomplete: true });
  assert.ok(read.ok, `positive control: the uncached read is complete (${read.unread.join(", ")})`);
  return read.rows;
};

test("W1-T17573 a second main-repair history read decompresses no archived rotation: the rung's next pass resolves the repair from the stored lines", async (t) => {
  const f = fixture(t);
  await f.sweep();
  f.log("main.repair.fix_opened", { offending_sha: RED, pr_url: FIX_PR, surface: "main" });
  f.log("main.repair.revert_opened", { offending_sha: RED, pr_url: REVERT_PR, surface: "main" });
  // Every row so far, the inherited red and both repair PRs among the sweep's own, is archived.
  f.rotate(["2026-12-19T09:00:00.000Z", "2026-12-19T10:00:00.000Z"]);
  assert.equal(archives(f.dir).length, 2);
  assert.equal(f.rows(MAIN_INHERITED_RED_STEP).length, 0, "fixture: the inherited red is only in an archive");
  const before = await uncached(f.dir);
  assert.deepEqual(before.map((row) => row.step), [MAIN_INHERITED_RED_STEP, "main.repair.fix_opened", "main.repair.revert_opened"],
    "positive control: the archives hold the repair's history");

  // The first pass reads the archives; its PR reads fail, so it resolves nothing yet.
  f.state.green = FIXED;
  f.state.waitForPrRead = true;
  await f.observe();
  assert.equal(f.rows("main.repair.resolved").length, 0);
  assert.equal(storeFiles(f.dir).length, 2, "the first pass stores each archive it opened");

  for (const path of archives(f.dir)) scramble(path);
  await assert.rejects(readMainRepairHistory(f.dir, null), /main repair history is incomplete: .*ledger\./,
    "positive control: a scrambled archive is unreadable when opened");

  f.state.waitForPrRead = false;
  await f.observe();
  const resolved = f.rows("main.repair.resolved");
  assert.equal(resolved.length, 1, "the next pass reads the archived history without opening an archive");
  assert.equal(resolved[0]?.offending_sha, RED);
  assert.equal(resolved[0]?.fixed_at_sha, FIXED);
  assert.deepEqual(resolved[0]?.closed_prs, [FIX_PR, REVERT_PR], "the archived repair PRs are closed");
  assert.deepEqual(f.closes, [FIX_PR, REVERT_PR]);

  const store = mainRepairHistoryLineDigests(f.dir);
  const again = await readMainRepairHistory(f.dir, store);
  assert.deepEqual(again.slice(0, before.length), before, "the stored lines are the archived rows, in order");
  assert.deepEqual(store.counts(), { hits: 2, parsed: 0, writeFailed: 0, pruned: 0 }, "every archive is answered from the store");
});

test("W1-T17573 the cached main-repair history read returns the uncached rows, including a live-file row and a rotation archived after the first read", async (t) => {
  // W1-T14416 criterion 2's path: a probe that still fails on main dispatches a fix, so the rung writes the rows.
  const f = fixture(t, { [FILE]: "passes", [OTHER_FILE]: "fails" });
  await f.sweep();
  await f.sweep(FIXED);
  f.state.green = FIXED;
  await f.observe();
  await f.observe();
  await f.observe();
  for (const step of [MAIN_INHERITED_RED_STEP, "sweep.base_reproduction", "main.repair.fix_dispatched", "main.repair.fix_opened"]) {
    assert.ok(f.rows(step).length > 0, `fixture: the writers emitted ${step}`);
  }
  const written = readLedgerLines(f.ledgerPath); // ledger-read-intent: live
  const history = written.filter((row) => MAIN_REPAIR_HISTORY_STEPS.includes(String(row.step)));
  const inherited = readFileSync(f.ledgerPath, "utf8").split("\n").find((line) => line.includes(`"step":"${MAIN_INHERITED_RED_STEP}"`));
  assert.ok(inherited, "fixture: the sweep's inherited row");
  // The newest history row stays in the live file; every row before it is archived.
  f.rotate(["2026-12-19T09:00:00.000Z", "2026-12-19T10:00:00.000Z"],
    written.length - written.findLastIndex((row) => MAIN_REPAIR_HISTORY_STEPS.includes(String(row.step))));
  // A rotation re-carries decision rows into the live file: the replayed line must be deduped exactly as before.
  writeFileSync(f.ledgerPath, `${readFileSync(f.ledgerPath, "utf8")}${inherited}\n`);

  const plain = await uncached(f.dir);
  assert.deepEqual(plain, history, "positive control: every history row once, in order, the replay deduped");
  assert.ok(f.rows(String(history.at(-1)?.step)).length > 0, "positive control: the newest history row is live");
  const first = mainRepairHistoryLineDigests(f.dir);
  assert.deepEqual(await readMainRepairHistory(f.dir, first), plain, "the stored read returns the uncached rows, in order");
  assert.deepEqual(first.counts(), { hits: 0, parsed: 2, writeFailed: 0, pruned: 0 });

  // A rotation archived after the first read: a later sweep hands over a new red, and the live file rotates.
  await f.sweep(HEAD);
  f.rotate(["2026-12-19T11:00:00.000Z"]);
  f.log("main.repair.fix_opened", { offending_sha: HEAD, pr_url: FIX_PR, surface: "main" });
  assert.equal(archives(f.dir).length, 3);
  const later = await uncached(f.dir);
  assert.ok(later.length > plain.length + 1, "positive control: the new archive's rows are read");
  assert.equal(later.at(-1)?.offending_sha, HEAD, "positive control: the new live row is read");
  const second = mainRepairHistoryLineDigests(f.dir);
  assert.deepEqual(await readMainRepairHistory(f.dir, second), later);
  assert.deepEqual(second.counts(), { hits: 2, parsed: 1, writeFailed: 0, pruned: 0 }, "only the new archive is parsed");
  assert.deepEqual(await readMainRepairHistory(f.dir, mainRepairHistoryLineDigests(f.dir)), later, "and then answered from the store");
});

test("W1-T17573: an archive no store answers still refuses the history, beside archives the store does answer", async (t) => {
  const f = fixture(t);
  await f.sweep();
  f.log("main.repair.fix_opened", { offending_sha: RED, pr_url: FIX_PR, surface: "main" });
  f.rotate(["2026-12-19T09:00:00.000Z"]);
  const stored = await readMainRepairHistory(f.dir);
  assert.deepEqual(stored, await uncached(f.dir), "the default read stores the archive and returns its rows");
  assert.deepEqual(storeFiles(f.dir), [`${archives(f.dir)[0]!.split("/").at(-1)}.lines.json`]);

  f.log("main.repair.revert_opened", { offending_sha: RED, pr_url: REVERT_PR, surface: "main" });
  f.rotate(["2026-12-19T10:00:00.000Z"]);
  const [old, fresh] = archives(f.dir);
  scramble(fresh!);
  scramble(old!);
  const store = mainRepairHistoryLineDigests(f.dir);
  await assert.rejects(readMainRepairHistory(f.dir, store), (error: Error) => {
    assert.match(error.message, /^main repair history is incomplete: /);
    assert.ok(error.message.includes(fresh!), "the archive no store holds is named unread");
    assert.ok(!error.message.includes(old!), "the stored archive is answered, not unread");
    return true;
  });
  assert.equal(store.counts().hits, 1, "the stored archive was answered beside the unread one");
  assert.equal(store.counts().parsed, 0, "an unread archive is never stored");
  await assert.rejects(readMainRepairHistory(f.dir), /main repair history is incomplete/, "the default read refuses it too");
});
