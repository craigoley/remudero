/** The one-shot startup disk rung delegates three cleanups before worktree creation. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";

import { logDiskReclaimRung } from "#src/run-task.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import { LOOSE_OBJECT_FLOOR, reapGitObjectsAsync } from "#src/lib/object-reaper.js";
import { sweepStaleTempDirs } from "#src/lib/tmp.js";
import { sweepStaleWorkerHomes } from "#src/lib/worker-home.js";
import type { Config } from "#src/lib/config.js";
import type { TempSweepSummary } from "#src/lib/tmp.js";
import type { WorkerHomeSweepSummary } from "#src/lib/worker-home.js";

const runTaskSrc = readFileSync(fileURLToPath(new URL("../src/cli/commands/run-task-verb.ts", import.meta.url)), "utf8");
const CONFIG = { root: "/nonexistent-repo-root-for-disk-reclaim-test" } as unknown as Config;

function tempSummary(over: Partial<TempSweepSummary> = {}): TempSweepSummary {
  return { removed: [], kept: [], oldestKeptAgeMs: null, ...over };
}
function homeSummary(over: Partial<WorkerHomeSweepSummary> = {}): WorkerHomeSweepSummary {
  return { removed: [], kept: [], ...over };
}
// ── 1. WIRING: the one-shot dispatch body really calls the rung ────────────────────────────

test("runTaskBody calls logDiskReclaimRung — AFTER logWorktreeReapBootSurvey, BEFORE this run's OWN worktreeAdd", () => {
  const bodyIdx = runTaskSrc.indexOf("async function runTaskBody(");
  assert.ok(bodyIdx >= 0, "run-task.ts must define runTaskBody — the one-shot dispatch's own body");

  const reapBootIdx = runTaskSrc.indexOf("logWorktreeReapBootSurvey(", bodyIdx);
  assert.ok(reapBootIdx > bodyIdx, "runTaskBody must call logWorktreeReapBootSurvey — its sibling debris-reclaim rung");

  const diskReclaimIdx = runTaskSrc.indexOf("await logDiskReclaimRung(", bodyIdx);
  assert.ok(diskReclaimIdx > bodyIdx, "runTaskBody must call logDiskReclaimRung — the W1-T411 rung");
  assert.ok(diskReclaimIdx > reapBootIdx, "the disk-reclaim rung must run AFTER logWorktreeReapBootSurvey");

  const worktreeAddIdx = runTaskSrc.indexOf("await worktreeAddAsync(", bodyIdx);
  assert.ok(worktreeAddIdx > diskReclaimIdx, "the disk-reclaim rung must run BEFORE this run's own worktreeAdd");
  const startup = runTaskSrc.slice(reapBootIdx, worktreeAddIdx);
  assert.match(startup, /const objectSweep = opts\.reapStartupObjects === undefined \? undefined : \{\s*repoDir,/);
  assert.match(startup, /ownInflightLock: basename\(inflightLockPath\(join\(config.root, "state", "inflight"\), taskId\)\)/);
  assert.match(startup, /await logDiskReclaimRung\(config, log, \{ objectSweep \}\)/);
});

// ── 2. NO NEW PREDICATE: no age/liveness arithmetic of its own, full delegation ────────────

describe("no new predicate — every decision stays inside the sweep that already owns it", () => {
  it("the function body introduces no age arithmetic or liveness probe of its own", () => {
    const defMarker = "async function logDiskReclaimRung(";
    const endMarker = "\n}\n";
    const start = runTaskSrc.indexOf(defMarker);
    const end = runTaskSrc.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, "must locate logDiskReclaimRung's full body in source");
    const body = runTaskSrc.slice(start, end);

    assert.doesNotMatch(body, /Date\.now\(\)/, "no clock read of its own — age is entirely the sweep's job");
    assert.doesNotMatch(body, /mtimeMs/, "no mtime comparison of its own");
    assert.doesNotMatch(body, /maxAgeMs:\s*\d/, "no age ceiling literal passed to any sweep — defaults only");
    assert.doesNotMatch(body, /isPidAlive|process\.kill/, "no liveness probe of its own — the sweeps own their liveness checks");
  });

  it("reports exactly what each injected sweep decides, with no extra filtering layered on top", async () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    const result = await logDiskReclaimRung(CONFIG, (s, f) => lines.push([s, f]), {
      sweepTempDirs: () => tempSummary({ removed: ["rmd-a", "rmd-b", "rmd-c"] }),
      sweepWorkerHomes: () => homeSummary({ removed: ["worker-home-1"] }),
    });
    assert.equal(result.tempDirsRemoved, 3, "the temp-dir count is exactly what the sweep returned");
    assert.equal(result.workerHomesRemoved, 1);
  });

  it("an injected sweep that reclaims nothing is reported as nothing — the rung invents no reclaim of its own", async () => {
    const result = await logDiskReclaimRung(CONFIG, () => {}, {
      sweepTempDirs: () => tempSummary(),
      sweepWorkerHomes: () => homeSummary(),
    });
    assert.deepEqual(result, {
      tempDirsRemoved: 0,
      workerHomesRemoved: 0,
      objectsPruned: 0,
      objectsWouldPrune: 0,
    });
  });
});

// ── 3. THROW ISOLATION: a throw in either sweep never blocks the dispatch or the other sweep ─

describe("throw isolation — each sweep is its own guard", () => {
  it("sweepStaleTempDirs throwing still lets its sibling reclaim, and never throws out of the rung", async () => {
    const result = await logDiskReclaimRung(CONFIG, () => {}, {
      sweepTempDirs: () => {
        throw new Error("tmp root unreadable");
      },
      sweepWorkerHomes: () => homeSummary({ removed: ["worker-home-1"] }),
    });
    assert.equal(result.tempDirsRemoved, 0, "the failed sweep contributes nothing, never a partial/garbage count");
    assert.equal(result.workerHomesRemoved, 1, "the worker-home sweep still ran");
  });

  it("sweepStaleWorkerHomes throwing still lets its sibling reclaim", async () => {
    const result = await logDiskReclaimRung(CONFIG, () => {}, {
      sweepTempDirs: () => tempSummary({ removed: ["rmd-a"] }),
      sweepWorkerHomes: () => {
        throw new Error("worker-home parent unreadable");
      },
    });
    assert.equal(result.tempDirsRemoved, 1);
    assert.equal(result.workerHomesRemoved, 0);
  });

  it("both sweeps throwing is still caught — the rung returns all-zero, never throws", async () => {
    await assert.doesNotReject(async () => {
      const result = await logDiskReclaimRung(CONFIG, () => {}, {
        sweepTempDirs: () => {
          throw new Error("a");
        },
        sweepWorkerHomes: () => {
          throw new Error("b");
        },
      });
      assert.deepEqual(result, {
        tempDirsRemoved: 0,
        workerHomesRemoved: 0,
          objectsPruned: 0,
          objectsWouldPrune: 0,
      });
    });
  });
});

// ── 4. LEDGER SAFETY: real sweeps, real fixtures — the ledger is never a removal candidate ──

function fixtureBase(): { root: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-disk-reclaim-rung-")));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("ledger safety — real sweeps, real fixtures, none reach state/ledger.ndjson or its rotations", () => {
  it("sweepStaleTempDirs never removes an rmd-prefixed FILE (a ledger masquerading under the rmd prefix)", async () => {
    const f = fixtureBase();
    try {
      const past = new Date(Date.now() - 30 * 60 * 60 * 1000); // past the 24h ceiling
      const ledgerFile = join(f.root, "rmd-ledger.ndjson");
      writeFileSync(ledgerFile, '{"step":"run.start"}\n');
      utimesSync(ledgerFile, past, past);
      const rotationFile = join(f.root, "rmd-ledger.ndjson.1.gz");
      writeFileSync(rotationFile, Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
      utimesSync(rotationFile, past, past);
      // A genuine leak alongside it, to prove the sweep is actually armed against this root.
      const leak = join(f.root, "rmd-review-old");
      mkdirSync(leak, { recursive: true });
      utimesSync(leak, past, past);

      const result = await logDiskReclaimRung(CONFIG, () => {}, {
        sweepTempDirs: () => sweepStaleTempDirs({ root: f.root }),
        sweepWorkerHomes: () => homeSummary(),
      });

      assert.equal(result.tempDirsRemoved, 1, "only the real directory leak is reclaimed");
      assert.equal(existsSync(ledgerFile), true, "the ledger FILE survives — not a directory");
      assert.equal(existsSync(rotationFile), true, "the gzipped rotation survives — not a directory");
      assert.equal(existsSync(leak), false, "the real leak IS reclaimed — the sweep is genuinely armed");
    } finally {
      f.cleanup();
    }
  });

  it("sweepStaleWorkerHomes never removes a worker-home-prefixed FILE (a ledger masquerading under the prefix)", async () => {
    const f = fixtureBase();
    try {
      const past = new Date(Date.now() - 30 * 60 * 60 * 1000);
      const workerHomeRoot = join(f.root, "worker-home");
      const ledgerFile = join(f.root, "worker-home-ledger.ndjson");
      writeFileSync(ledgerFile, '{"step":"run.start"}\n');
      utimesSync(ledgerFile, past, past);
      const leak = join(f.root, "worker-home-abc123");
      mkdirSync(leak, { recursive: true });
      utimesSync(leak, past, past);

      const result = await logDiskReclaimRung(CONFIG, () => {}, {
        sweepTempDirs: () => tempSummary(),
        sweepWorkerHomes: () => sweepStaleWorkerHomes(workerHomeRoot),
      });

      assert.equal(result.workerHomesRemoved, 1, "only the real directory leak is reclaimed");
      assert.equal(existsSync(ledgerFile), true, "the ledger FILE survives — not a directory");
      assert.equal(existsSync(leak), false, "the real leak IS reclaimed — the sweep is genuinely armed");
    } finally {
      f.cleanup();
    }
  });

});

// ── 5. ONE LEDGER LINE, and it is not decision-relevant ─────────────────────────────────────

describe("one ledger line, summarising the whole rung, and it is not decision-relevant", () => {
  it("W1-T18235: the disk step runs the three remaining cleanups and surveys no clone", async () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    const repoDir = join(CONFIG.root, "repos", "managed");
    const lock = "task.lock";
    const result = await logDiskReclaimRung(CONFIG, (s, f) => lines.push([s, f]), {
      sweepTempDirs: () => tempSummary({ removed: ["rmd-a", "rmd-b"] }),
      sweepWorkerHomes: () => homeSummary({ removed: ["worker-home-1"] }),
      objectSweep: {
        repoDir,
        ownInflightLock: lock,
        reap: async (dir, inflight, deps) => {
          assert.equal(dir, repoDir);
          assert.equal(inflight, join(CONFIG.root, "state", "inflight"));
          assert.equal(deps.ownInflightLock, lock);
          assert.equal(deps.dryRun, false, "the shipped object policy arms the sweep");
          return { pruned: 3, looseBefore: 9000 };
        },
      },
    });
    assert.deepEqual(result, { tempDirsRemoved: 2, workerHomesRemoved: 1, objectsPruned: 3, objectsWouldPrune: 0 });
    assert.equal(lines.length, 1, "exactly one ledger line for the whole rung, not one per sweep");
    const [step, fields] = lines[0];
    assert.equal(step, "run.disk_reclaim");
    assert.deepEqual(fields, {
      tmp_dirs_removed: 2,
      worker_homes_removed: 1,
      objects_pruned: 3,
      objects_would_prune: 0,
    });
    assert.equal(DECISION_RELEVANT_LEDGER_STEPS.has(step), false, "the summary line must not be decision-relevant");
  });

  it("stays silent when nothing was reclaimed", async () => {
    const lines: string[] = [];
    await logDiskReclaimRung(CONFIG, (s) => lines.push(s), {
      sweepTempDirs: () => tempSummary(),
      sweepWorkerHomes: () => homeSummary(),
    });
    assert.deepEqual(lines, [], "a pass that reclaims nothing writes no ledger line");
  });
});

test("W1-T18235: the object cleanup still reads a missing lsof as in use", async (t) => {
  const fixture = fixtureBase();
  t.after(fixture.cleanup);
  const repoDir = join(fixture.root, "repos", "managed");
  const emptyBin = join(fixture.root, "empty-bin");
  mkdirSync(emptyBin);
  const savedPath = process.env.PATH;
  process.env.PATH = emptyBin;
  let refusal: string | undefined;
  try {
    const result = await logDiskReclaimRung({ ...CONFIG, root: fixture.root }, () => {}, {
      sweepTempDirs: () => tempSummary(),
      sweepWorkerHomes: () => homeSummary(),
      objectSweep: {
        repoDir,
        reap: async (dir, inflight, deps) => {
          const result = await reapGitObjectsAsync(dir, inflight, {
            ...deps,
            looseObjectCount: () => LOOSE_OBJECT_FLOOR + 1,
            listWorktrees: () => [],
            runPrune: () => assert.fail("a missing lsof must refuse pruning"),
          });
          refusal = result.refusedBecause;
          return result;
        },
      },
    });
    assert.equal(result.objectsPruned, 0);
    assert.match(refusal ?? "", /^1 open handle/);
  } finally {
    process.env.PATH = savedPath;
  }
});
