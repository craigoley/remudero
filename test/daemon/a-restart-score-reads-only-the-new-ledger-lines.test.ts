// While main is ahead of the running daemon, every refill decision scores a restart, and each score read the whole live
// ledger again to find a few refused reviews: up to 775 times in an hour on 2026-12-26. The score now reads the matching
// lines from a tail that reads only what was appended.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runDaemon, RESTART_SCORE_LINE, type DaemonDeps, type DaemonSummary } from "#src/lib/daemon.js";
import { createLiveLedgerLineTail } from "#src/lib/live-ledger-tail.js";
import { loadPlan } from "#src/lib/plan.js";
import { trackInFlightReview } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

const AT = "2026-10-03T15:29:13.000Z";
const refusal = (n: number): string =>
  JSON.stringify({ ts: AT, step: "review.post_refused", run_id: `r${n}`, reviewer_code_freshness: "stale", reviewer_code_sha: "a".repeat(40) });
const other = (n: number): string => JSON.stringify({ ts: AT, step: "daemon.idle_reasons", run_id: `r${n}`, detail: "waiting ".repeat(40) });

/** What a whole read finds, less the last line while its newline has not landed. */
function wholeRead(path: string): string[] {
  const text = nodeFs.existsSync(path) ? nodeFs.readFileSync(path, "utf8") : "";
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter((line) => RESTART_SCORE_LINE.test(line));
}

test("the restart score's lines match a whole read across appends, torn lines, a rotation and a missing file", (t) => {
  const { dir } = ownedFixtureDir(t, "restart-score-lines");
  const path = join(dir, "ledger.ndjson");
  const tail = createLiveLedgerLineTail(path, RESTART_SCORE_LINE);
  const same = (label: string, count: number): void => {
    const got = tail();
    assert.deepEqual(got, wholeRead(path), label);
    assert.equal(got.length, count, label);
  };
  same("no ledger yet", 0);
  nodeFs.writeFileSync(path, `${other(1)}\n${refusal(1)}\n`);
  same("the first read", 1);
  nodeFs.appendFileSync(path, `${other(2)}\n{"step":"review.post_refused","tor\n${refusal(2)}\n${JSON.stringify({ ts: AT, step: "incident.event" })}\n`);
  same("a torn complete line is kept for the count of torn lines", 4);
  nodeFs.appendFileSync(path, refusal(3).slice(0, 40));
  same("a line still being written waits", 4);
  nodeFs.appendFileSync(path, `${refusal(3).slice(40)}\n`);
  same("the finished line is read once", 5);
  nodeFs.renameSync(path, join(dir, "ledger.old.ndjson"));
  nodeFs.writeFileSync(path, `${refusal(4)}\n`);
  same("a rotation starts the lines again", 1);
});

/** The bytes `work` read from files. */
function bytesRead(t: TestContext, work: () => void): number {
  let bytes = 0;
  const fs = process.getBuiltinModule("node:fs");
  const [readSync, readFileSync] = [fs.readSync, fs.readFileSync];
  const one = t.mock.method(fs, "readSync", (...args: unknown[]) => {
    const n = Reflect.apply(readSync, fs, args) as number;
    bytes += n;
    return n;
  });
  const whole = t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    const read = Reflect.apply(readFileSync, fs, args) as string | Buffer;
    bytes += read.length;
    return read;
  });
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    one.mock.restore();
    whole.mock.restore();
    syncBuiltinESMExports();
  }
  return bytes;
}

test("the daemon command scores a restart from the lines appended to its own ledger", async (t) => {
  const { dir: home } = ownedFixtureDir(t, "restart-score-home");
  const stateDir = join(home, "Remudero", "state");
  nodeFs.mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  nodeFs.mkdirSync(stateDir, { recursive: true });
  nodeFs.writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root: join(home, "Remudero") }));
  nodeFs.writeFileSync(join(home, "tasks.yaml"), "[]\n");
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  let captured: DaemonDeps | undefined;
  try {
    assert.equal(await daemonCommand(["--allow-self-target", "--plan", join(home, "tasks.yaml"), "--max", "0"], {
      runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    }), 0);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  }
  const scoreLines = captured?.readRestartScoreLines;
  assert.ok(scoreLines, "the command gives the daemon its restart-score lines");

  const path = join(stateDir, "ledger.ndjson");
  nodeFs.appendFileSync(path, `${Array.from({ length: 2_000 }, (_, i) => other(i)).join("\n")}\n${refusal(1)}\n`);
  assert.deepEqual(scoreLines(), [refusal(1)]);
  nodeFs.appendFileSync(path, `${refusal(2)}\n`);
  let again: readonly string[] = [];
  const read = bytesRead(t, () => { again = scoreLines(); });
  assert.deepEqual(again, [refusal(1), refusal(2)]);
  assert.ok(read > 0 && read < 1_000, `the second score read ${read} bytes`);
  const all = bytesRead(t, () => { wholeRead(path); });
  assert.ok(all > 500_000, `positive control: a whole read is ${all} bytes`);
});

test("a restart decision counts the withheld reviews without reading the whole ledger", async (t) => {
  const { dir } = ownedFixtureDir(t, "restart-score-loop");
  const planPath = join(dir, "tasks.yaml");
  nodeFs.writeFileSync(planPath, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  let release = (): void => {};
  void trackInFlightReview(new Promise<void>((resolve) => { release = resolve; }), { taskId: "A", prNumber: 1 });
  const decisions: Record<string, unknown>[] = [];
  let waits = 0;
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async (id) => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }),
    now: () => fixedClock(Date.parse(AT)).date(),
    sleep: async () => { if (++waits >= 4) release(); },
    log: (step, extra = {}) => {
      if (step !== "daemon.freshness_decision") return;
      decisions.push(extra);
      release();
    },
    sweep: async () => ({}),
    checkFreshness: () => ({ stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40),
      changes: [{ sha: "c1".repeat(20), subject: "fix: a", files: ["src/lib/review.ts"] }] }),
    readLedgerLines: () => [],
    readRestartScoreLines: () => [refusal(1), refusal(2)],
  }, { freshnessMinLifetimeMs: 0, sweepWallClockBoundMs: 60_000 });
  assert.equal(decisions[0]?.withheld_reviews, 2);
  assert.equal(decisions[0]?.action, "restart");
});
