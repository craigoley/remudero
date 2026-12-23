// W1-T18050 — a repaired flake reopens only on runs created after the repair merged.
// Live case 2026-12-21: W1-T17622 was filed over three runs of 12-14 and 12-15, days after #22434 (W1-T16485)
// had repaired the same test at 2026-12-16T04:52Z. The fleet then built the repair a second time.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { flakeIncidentOrigin, runFlakeIncidentGardener, type FlakeIncidentSources } from "#src/lib/flake-incident-gardener.js";
import { selectorShadowFlakeLedger } from "#src/lib/selector-shadow-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const FILE = "test/plan/plan-task-migration-preview-dependency-order.test.ts";
const ORIGIN = flakeIncidentOrigin(FILE, "migration preview uses actual dispatch order");
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-21T11:30:00Z");
const REPAIRED = Date.parse("2026-12-16T04:52:37Z");
const REPAIR = { sha: "8ca6af7777f68ad3d1172e6458bf7d9fea3c9635", mergedMs: REPAIRED };

type Row = Record<string, unknown>;

/** The first filing is older than the evidence window, as it was live, so only the repair can date the runs. */
async function pass(evidence: (write: ReturnType<typeof writers>) => void, sources: Partial<FlakeIncidentSources> = { repairMerge: () => REPAIR }, root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18050-`))) {
  try {
    mkdirSync(join(root, "state"));
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    mkdirSync(join(root, "test", "plan"), { recursive: true });
    writeFileSync(join(root, FILE), "// the filing's admission reads that the file exists\n");
    const ledger = join(root, "state", "ledger.ndjson");
    const log = (step: string, extra: Row = {}, ts = NOW) => appendFileSync(ledger, JSON.stringify({ ts: new Date(ts).toISOString(), step, ...extra }) + "\n");
    evidence(writers(log));
    const landed: string[] = [];
    await runFlakeIncidentGardener({
      stateDir: join(root, "state"), repoRoot: root, clock: fixedClock(NOW), log,
      openWorkspace: () => ({
        root, branch: "selector-shadow-garden-1", dispose: () => {},
        land: (opts: { title: string }) => (landed.push(opts.title), "https://github.com/acme/remudero/pull/30001"),
      }),
    }, {
      mintTaskId: () => "W1-T17622", readChangedPaths: () => ["src/lib/unrelated.ts"], readSource: () => "", opsSnapshot: () => undefined,
      planTasks: () => [{ id: "W1-T16485", origin: ORIGIN, status: "merged" }, { id: "W1-T1", origin: "flake-incident:test/other.test.ts", status: "merged" }],
      ...sources,
    });
    const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);
    return { filed: landed.length, rows: (step: string) => rows.filter((r) => r.step === step) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function writers(log: (step: string, extra?: Row, ts?: number) => void) {
  return {
    /** The real shard-row writer. `readMs` is when the log was read, which is always after the run. */
    shard: (pr: number, createdMs: number | undefined, readMs: number) =>
      selectorShadowFlakeLedger((step, extra) => log(step, extra, readMs))(49_000_000_000 + pr, [{ shard: 3, file: FILE, retryOutcome: "recovered" }],
        { prNumber: pr, headSha: `head-${pr}`, baseSha: `base-${pr}`, ...(createdMs === undefined ? {} : { createdMs }) }),
    fixRound: (pr: number, ts: number) => {
      log("fix.scope_rerouted", { task_id: `W1-T${pr}`, attribution: "diff-cannot-reach", failing_test_files: [FILE], head_sha: `head-${pr}` }, ts);
      log("test.flake_retry", { task_id: `W1-T${pr}`, file: FILE, source: "fix-round", retry_outcome: "recovered", pr_numbers: [pr], head_sha: `head-${pr}` }, ts);
    },
  };
}
const PRS = [2001, 2002, 2003];

test("W1-T18050 criterion 1: failures that ran after the last filing but on code without its merged repair do not file the incident again", async () => {
  // Each log was read after the repair merged, and a fix round rerouted the same retries later still.
  const old = await pass((write) => PRS.forEach((pr) => { write.shard(pr, REPAIRED - HOUR, REPAIRED + HOUR); write.fixRound(pr, REPAIRED + 2 * HOUR); }));
  assert.equal(old.filed, 0);
  assert.deepEqual(old.rows("flake_incident.skipped").map((r) => r.reason), [`repaired-by ${REPAIR.sha}`]);

  // Two failures on repaired code are short of the bar; an older third does not make it up.
  const mixed = await pass((write) => PRS.forEach((pr, i) => write.shard(pr, i === 0 ? REPAIRED - HOUR : REPAIRED + HOUR, REPAIRED + 2 * HOUR)));
  assert.equal(mixed.filed, 0);

  // Rows written before the repair merged cannot be about code that holds it, whatever else they leave out.
  const undated = await pass((write) => { write.shard(2001, undefined, REPAIRED - HOUR); write.fixRound(2002, REPAIRED - HOUR); write.fixRound(2003, REPAIRED - HOUR); });
  assert.equal(undated.filed, 0);
});

test("W1-T18050 criterion 2: invariant:real-recurrence-reopens — failures on code that holds the repair file a new incident", async () => {
  const again = await pass((write) => PRS.forEach((pr) => write.shard(pr, REPAIRED + HOUR, REPAIRED + 2 * HOUR)));
  assert.equal(again.filed, 1);
  const never = await pass((write) => PRS.forEach((pr) => write.shard(pr, REPAIRED - HOUR, REPAIRED + HOUR)), { repairMerge: () => undefined });
  assert.equal(never.filed, 1, "with no merged repair every failure counts");
});

test("W1-T18050 criterion 3: invariant:unknown-start-counts — a run with no recorded start, or an unreadable main, is judged as today", async () => {
  const undated = await pass((write) => { write.shard(2001, undefined, REPAIRED + HOUR); write.fixRound(2002, REPAIRED + HOUR); write.fixRound(2003, REPAIRED + HOUR); });
  assert.equal(undated.filed, 1);
  const unread = await pass((write) => PRS.forEach((pr) => write.shard(pr, REPAIRED - HOUR, REPAIRED + HOUR)), { repairMerge: () => { throw new Error("no origin/main"); } });
  assert.equal(unread.filed, 1);
  assert.match(String(unread.rows("flake_incident.main_unread")[0]!.error), /no origin\/main/);
});

test("W1-T18050: the repair is the newest merge of any incident task on the same test file", async () => {
  const between = (write: ReturnType<typeof writers>) => PRS.forEach((pr) => write.shard(pr, REPAIRED + HOUR, REPAIRED + 3 * HOUR));
  const second = { sha: "f".repeat(40), mergedMs: REPAIRED + 2 * HOUR };
  const tasks = (secondOrigin: string) => ({
    planTasks: () => [{ id: "W1-T16485", origin: ORIGIN, status: "merged" }, { id: "W1-T2", origin: secondOrigin, status: "merged" }],
    repairMerge: (id: string) => (id === "W1-T2" ? second : REPAIR),
  });
  const both = await pass(between, tasks(flakeIncidentOrigin(FILE, "another title")));
  assert.deepEqual([both.filed, both.rows("flake_incident.skipped")[0]!.reason], [0, `repaired-by ${second.sha}`]);
  assert.equal((await pass(between, tasks("flake-incident:test/other.test.ts"))).filed, 1, "another test's repair is not this one's");
});

test("W1-T18050: without an injected reader the repair is its trailer on the checkout's origin/main", async () => {
  // The commit is made now, so it lands after every run here.
  const evidence = (write: ReturnType<typeof writers>) => PRS.forEach((pr) => write.shard(pr, REPAIRED + HOUR, REPAIRED + 2 * HOUR));
  const checkout = (message: string) => {
    const repo = gitRepo({ kind: "w1-t18050" });
    repo.git("commit", "--quiet", "--allow-empty", "-m", message);
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    return { dir: repo.dir, sha: repo.git("rev-parse", "HEAD") };
  };
  const repaired = checkout("fix: raise the limit\n\nRemudero-Task: W1-T16485\n\nCo-authored-by: a <a@example.com>");
  const held = await pass(evidence, {}, repaired.dir);
  assert.deepEqual([held.filed, held.rows("flake_incident.skipped")[0]?.reason], [0, `repaired-by ${repaired.sha}`]);
  const unrelated = await pass(evidence, {}, checkout("fix: other\n\nRemudero-Task: W1-T1").dir);
  assert.deepEqual([unrelated.filed, unrelated.rows("flake_incident.main_unread")], [1, []]);
});
