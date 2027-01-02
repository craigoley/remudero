/**
 * The ledger projector: tails one instance's ledger into its read model (Phase 1 design §1.1–§1.3;
 * P1-02). The ledger stays authoritative and the read model is rebuildable from it (W1-T3196).
 *
 * It reads every rotation form a union reader must read: the live file, dated and part-numbered
 * archives, gzip or plain (`ledgerRotationEntries`). A row's identity is its exact line, keyed on
 * its own `ts` so inserts land near the B-tree's right edge (a random key cost 151 s against 6.1 s
 * on the fleet host). Rows and the checkpoint covering them commit in one fenced transaction, so a
 * crash at any point resumes to exactly what a clean rebuild produces.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, watch as watchDir, type BigIntStats } from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { systemClock, type Clock } from "./clock.js";
import { DECISION_RELEVANT_LEDGER_STEPS, EXTERNAL_EFFECT_RECONCILED_STEP, MODEL_ATTRIBUTION_LEDGER_STEPS, RENDER_RELEVANT_LEDGER_STEPS } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { ledgerRotationEntries, type LedgerCorpusEntry } from "./ledger-union.js";
import { openReadModel, withWriteTransaction, type ReadModelDb, type ReadModelLease, type ReadModelStatement } from "./read-model-db.js";
import { REPO_ROW_PROJECTION } from "./repo-row-projection.js";
import { RECENT_ROW_PROJECTION } from "./recent-projection.js";

export const LEDGER_PROJECTOR_SCHEMA_VERSION = 1;
/** A row stamped further ahead of ingest time than this is quarantined, not applied (design §1.2). */
export const FUTURE_ROW_TOLERANCE_MS = 5 * 60_000;
/** The live file is read in pieces of this size, one transaction each (design §1.1). */
export const DEFAULT_CHUNK_BYTES = 8 << 20;
/**
 * A directory mtime younger than this may still move within the same timestamp tick. The gate it settles only spares a
 * quiet directory its listing; a busy one is listed every tick, and each applied archive is then skipped by its `stat`.
 */
export const DIR_GATE_SETTLE_MS = 2_000;
/**
 * A closed gate re-lists after this long anyway: a directory whose mtime failed to move never hides a rotation for good.
 * It is also how often every archive's head is re-read even when `stat` says nothing changed: a recycled inode re-created
 * inside one timestamp tick can match an applied archive's stat, but never its head.
 */
export const DIR_GATE_RELIST_MS = 60_000;
/** The fewest lines a tick's first transaction applies, so a collapsed rate estimate still moves a backlog. */
export const MIN_TRANSACTION_LINES = 64;
/** The fact set's version: a change to what a fact holds bumps it, so an existing store replays the ledger. A step added to
 * {@link isFactStep} needs no bump: {@link addedFactSteps} dates it and the oracle's rolling heal fills in its older rows.
 * 4: the primary shadow notice's delivered selection binding. */
export const FACT_SET_VERSION = 4;
/** Meta key: each named fact step, and since when this store keeps it (0: since the store was built). */
const FACT_STEPS_META = "fact_steps";
/** The fact steps the stored rows were last cut to: a step that left the set since then may still have rows (W1-T20444). */
const FACT_STEPS_CUT_META = "fact_steps_cut";
/** How many of the newest rows of any step the activity ring keeps (Phase 4 design, `workstreams`). */
export const ACTIVITY_RING_ROWS = 500;
const FINGERPRINT_BYTES = 4_096;
/**
 * An archive checkpoint names its bytes, never its inode: a deleted archive's inode is recycled, so
 * a new file can arrive with an old name, inode and size. A read archive's `fp` is `head:<sha1>`;
 * one stopped mid-file is `partial:<decompressed length>:<sha1>`, its `off` into the decompressed text.
 */
const ARCHIVE_HEAD = "head:";
const PARTIAL_ARCHIVE = "partial:";
const STEP_KEY = '"step":"';

export const LEDGER_PROJECTOR_DDL = `
  CREATE TABLE IF NOT EXISTS source_file(name TEXT PRIMARY KEY, ino TEXT NOT NULL, size INTEGER NOT NULL,
    off INTEGER NOT NULL, fp TEXT) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS seen(ts_ms INTEGER NOT NULL, h INTEGER NOT NULL, PRIMARY KEY(ts_ms, h)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS fact(seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, ts_ms INTEGER NOT NULL, step TEXT NOT NULL,
    task_id TEXT, run_id TEXT, body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS fact_task ON fact(task_id, seq) WHERE task_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS fact_step ON fact(step, ts_ms);
  CREATE INDEX IF NOT EXISTS fact_task_run ON fact(task_id, run_id, seq) WHERE task_id IS NOT NULL AND run_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS fact_alias(task TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(task, seq)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS quarantine(ts_ms INTEGER NOT NULL, h INTEGER NOT NULL, ts TEXT NOT NULL, step TEXT NOT NULL,
    ingested_ms INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ts_ms, h)) WITHOUT ROWID;
  INSERT OR IGNORE INTO meta(k, v) VALUES('generation', '0');
`;

/**
 * W1-T9436: `fact_alias` names each fact row whose `task` differs from its `task_id` (a DAEMON-lane row naming the task
 * it acted on), so a task's own rows are read from the store by `fact_task` plus this table, as `buildLedgerIndex` files
 * them. The writer adds a row beside each such fact row; a store built before the table is backfilled once from its own
 * fact bodies, and this meta key says it was.
 */
export const FACT_ALIAS_META = "fact_alias";
const FACT_ALIAS_BACKFILLED = "backfilled";
const FACT_ALIAS_BACKFILL = `INSERT OR IGNORE INTO fact_alias(task, seq)
  SELECT json_extract(body, '$.task'), seq FROM fact
  WHERE json_type(body, '$.task') = 'text' AND json_type(body, '$.task_id') = 'text' AND json_extract(body, '$.task') <> json_extract(body, '$.task_id')`;

/** True once every fact row's alias is in `fact_alias`: written with the row, or backfilled. */
export function factAliasReady(db: ReadModelDb): boolean {
  return db.meta(FACT_ALIAS_META) === FACT_ALIAS_BACKFILLED;
}

/** Opens (or creates) one instance's projector read model under `stateDir` (core's, design §1.7). */
export function openProjectorReadModel(stateDir: string, instance: string, clock?: Clock, generation?: string | null): ReadModelDb {
  return openReadModel({ stateDir, instance, schemaVersion: LEDGER_PROJECTOR_SCHEMA_VERSION, ddl: `${LEDGER_PROJECTOR_DDL}
    INSERT OR IGNORE INTO meta(k, v) VALUES('instance', '${instance}');`, ...(clock ? { clock } : {}), ...(generation !== undefined ? { generation } : {}) });
}

/** A run's worker liveness transition: the now view carries `workerState` from it, so the fact store must keep it.
 *  Written only when the state changes, so it adds a row per transition, never one per worker event. */
const WORKER_STATE_STEP = "worker.state";

const NAMED_FACT_STEPS: ReadonlySet<string> = new Set([...DECISION_RELEVANT_LEDGER_STEPS, ...RENDER_RELEVANT_LEDGER_STEPS,
  ...MODEL_ATTRIBUTION_LEDGER_STEPS, "worker.assignment", WORKER_STATE_STEP, EXTERNAL_EFFECT_RECONCILED_STEP]);

/** The steps the fact store keeps (design §3.5 `FACT_STEPS`); every other row is identity-only. */
export function isFactStep(step: string): boolean {
  return NAMED_FACT_STEPS.has(step) || step.startsWith("panel.");
}

function storedFactSteps(db: ReadModelDb): Record<string, number> | undefined {
  const stored = db.meta(FACT_STEPS_META);
  return stored == null ? undefined : JSON.parse(stored) as Record<string, number>;
}

/**
 * The fact steps this store began to keep after it was built, each with the instant it did. An older row of such a step was
 * read as identity-only, so its fact is missing by design, not lost. Without the date, 16 of the 17 read-model pages from
 * 2026-11-30 to 2026-12-26 were this: each named only steps that had joined the set in the 15 hours before.
 */
export function addedFactSteps(db: ReadModelDb): ReadonlyMap<string, number> {
  return new Map(Object.entries(storedFactSteps(db) ?? {}).filter(([, since]) => since > 0));
}

/** Each step with a stored fact, by one seek of `fact_step` per step: a DISTINCT walks every fact. */
const STORED_STEPS = `WITH RECURSIVE stored(step) AS (SELECT min(step) FROM fact
  UNION ALL SELECT (SELECT min(step) FROM fact WHERE step > stored.step) FROM stored WHERE stored.step IS NOT NULL)
  SELECT step FROM stored WHERE step IS NOT NULL`;

/** A row's numeric spend field: the day's spend sums every run's first costed row, of whatever step it is. */
const COST_KEY = '"cost_usd":';

/**
 * Whether the fact store keeps a parsed row: a fact step, or any row carrying a numeric `cost_usd`.
 * `containment.probe` and `isolation.probe` price a run minutes before its first fact-step cost, and
 * a store without them read the day's spend short by that run (host, 2026-10-01T21:10:40Z).
 */
export function isFactRow(row: Record<string, unknown>, factStep: (step: string) => boolean = isFactStep): row is Record<string, unknown> & { step: string } {
  return typeof row.step === "string" && (factStep(row.step) || typeof row.cost_usd === "number");
}

/** Row identity: `(ts_ms, first 8 bytes of sha1(line))`, the exact-line equivalence W1-T4820 uses. */
export function ledgerLineIdentity(line: string): { ts: string; tsMs: number; h: bigint } {
  const end = line.startsWith('{"ts":"') ? line.indexOf('"', 7) : -1;
  const ts = end > 7 ? line.slice(7, end) : "";
  const parsed = ts ? Date.parse(ts) : Number.NaN;
  return { ts, tsMs: Number.isFinite(parsed) ? parsed : 0, h: createHash("sha1").update(line).digest().readBigInt64BE(0) };
}

/**
 * A table the projector maintains beside `fact`, fed each fresh line whose text carries one of its
 * `markers`, inside the transaction that checkpoints that line (design D3/D4). A projection whose
 * `version` a store has not built is rebuilt from the ledger: the store forgets every file it read.
 */
export interface LedgerRowProjection {
  name: string;
  version: number;
  tables: readonly string[];
  ddl: string;
  markers: readonly string[];
  apply(db: ReadModelDb, line: string, id: { ts: string; tsMs: number; h: bigint }, parse: () => Record<string, unknown> | undefined): void;
  /**
   * For a table of which `apply` reads and writes no row but the one that its line names: the key columns, which are also
   * the line's own fields. The oracle then copies only the named rows (read-model-consistency.ts). The greatest `seq` may be read as well.
   */
  rowKeys?: Readonly<Record<string, readonly string[]>>;
  /** Runs once per transaction after its rows are applied, before its checkpoint. */
  settle?(db: ReadModelDb): void;
}

const activityRingInserts = new WeakMap<ReadModelDb, ReadModelStatement>();

/**
 * The newest {@link ACTIVITY_RING_ROWS} rows of ANY step: operator activity ranks the newest rows of
 * every step, which `fact` cannot answer. Each transaction inserts its rows and then trims the ring
 * back to the newest by `(ts_ms, h)`, a function of the row set alone, so any read order leaves the
 * same rows. Trimming by `seq` kept a same-millisecond edge row by applied order, which the oracle's
 * re-application cannot reproduce: it re-ranked a trimmed twin newest, and the heal ping-ponged
 * (READ-MODEL-CONSOLE #9387, READ-MODEL-SITE #9511).
 *
 * `seq` is the order the projector applied the rows: within a file, the file's order. Operator
 * activity numbers and truncates same-millisecond rows in the order it is handed them, and the route
 * hands them in file order, so a ring ordered by `h` (version 1) gave a busy ledger's ties different
 * ids than the route (2026-10-05: 6 diffs in 7 shadow samples). A new row's rowid exceeds every row the
 * ring holds, which is all an order among held rows needs. A row whose `ts` is not its first key is
 * placed by its parsed `ts`, as the route ranks it, not at epoch 0 where `ledgerLineIdentity` puts it.
 * An exact duplicate line is applied once, as the route's union reader keeps it once (W1-T4820).
 * The projection no longer ranks ties by the order it is handed them (`rankedActivityRows`), because a
 * tie split by a rotation's retention reaches the route live row first and the ring in applied order.
 */
export const ACTIVITY_RING_PROJECTION: LedgerRowProjection = {
  name: "activity_ring",
  version: 2,
  tables: ["activity_ring"],
  // Version 1's table had no `seq`; a version change empties the store, so dropping it loses nothing.
  ddl: `DROP TABLE IF EXISTS activity_ring;
    CREATE TABLE activity_ring(seq INTEGER PRIMARY KEY, ts_ms INTEGER NOT NULL, h INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(ts_ms, h));
    CREATE INDEX activity_ring_order ON activity_ring(ts_ms, seq);`,
  markers: [STEP_KEY],
  apply(db, line, id, parse) {
    let insert = activityRingInserts.get(db);
    if (!insert) activityRingInserts.set(db, insert = db.prepare("INSERT OR IGNORE INTO activity_ring(ts_ms, h, body) VALUES(?, ?, ?)"));
    const ts = id.ts ? undefined : parse()?.ts;
    const parsed = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    insert.run(Number.isFinite(parsed) ? parsed : id.tsMs, id.h, line);
  },
  settle(db) {
    db.prepare(`DELETE FROM activity_ring WHERE (ts_ms, h) < (SELECT ts_ms, h FROM activity_ring ORDER BY ts_ms DESC, h DESC
      LIMIT 1 OFFSET ${ACTIVITY_RING_ROWS - 1})`).run();
  },
};

const taskActivityStatements = new WeakMap<ReadModelDb, { upsert: ReadModelStatement; lastSweep: ReadModelStatement; putSweep: ReadModelStatement }>();

/** A `sweep.disposed` disposition as the projection compares it: `===` on the parsed value, `undefined` included. */
const dispositionKey = (disposition: unknown): string => (disposition === undefined ? "" : JSON.stringify(disposition));

/**
 * Each task's newest CHANGED row of ANY step, by its `task_id`: the board's `lastActivityAt` join, which `fact`
 * cannot answer because it keeps only the steps a reader decides on. A `sweep.disposed` row repeating its pull
 * request's last disposition is not a change (W1-T14398): each sweep pass writes it again, and `changedActivityByTask`
 * skips it by the same rule, so the view and legacy date a task by the same row. The newer row wins, so any read
 * order leaves the same row. A PR's last disposition is kept in `task_activity_sweep`, whichever row names a task.
 *
 * Version 2 added the sweep rule: a store built at version 1 holds repeat rows' times, and nothing in it says which
 * rows those were, so the store re-reads the ledger (`buildProjections`). Ship it with `rmd read-model rebuild` per
 * instance first: the rebuilt generation carries version 2, so serve's store is not emptied while its views read it.
 */
export const TASK_ACTIVITY_PROJECTION: LedgerRowProjection = {
  name: "task_activity",
  version: 2,
  tables: ["task_activity", "task_activity_sweep"],
  rowKeys: { task_activity: ["task_id"], task_activity_sweep: ["pr_number"] },
  ddl: `CREATE TABLE IF NOT EXISTS task_activity(task_id TEXT PRIMARY KEY, ts_ms INTEGER NOT NULL, ts TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS task_activity_sweep(pr_number INTEGER PRIMARY KEY, ts_ms INTEGER NOT NULL, disposition TEXT NOT NULL) WITHOUT ROWID;`,
  markers: ['"task_id":"', '"step":"sweep.disposed"'],
  apply(db, _line, _id, parse) {
    const row = parse();
    const ts = row?.ts;
    const tsMs = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    if (!row || !Number.isFinite(tsMs)) return;
    let s = taskActivityStatements.get(db);
    if (!s) {
      taskActivityStatements.set(db, s = {
        upsert: db.prepare(`INSERT INTO task_activity(task_id, ts_ms, ts) VALUES(?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET ts_ms = excluded.ts_ms, ts = excluded.ts WHERE excluded.ts_ms > task_activity.ts_ms`),
        lastSweep: db.prepare("SELECT ts_ms, disposition FROM task_activity_sweep WHERE pr_number = ?"),
        putSweep: db.prepare("INSERT OR REPLACE INTO task_activity_sweep(pr_number, ts_ms, disposition) VALUES(?, ?, ?)"),
      });
    }
    if (row.step === "sweep.disposed" && typeof row.pr_number === "number") {
      const disposition = dispositionKey(row.disposition);
      const last = s.lastSweep.get(row.pr_number);
      // As the board judges it (`sweepRepeatOf`): the PR's newest disposition so far, the later-applied row winning a tie.
      if (!last || tsMs >= Number(last.ts_ms)) s.putSweep.run(row.pr_number, tsMs, disposition);
      if (last !== undefined && last.disposition === disposition) return;
    }
    if (typeof row.task_id !== "string") return;
    s.upsert.run(row.task_id, tsMs, ts as string);
  },
};

/** Each task's newest changed row time of any step (sweep repeats excluded), from {@link TASK_ACTIVITY_PROJECTION}; empty for a store that has not built it. */
export function readTaskActivity(db: ReadModelDb): Map<string, string> {
  const built = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'task_activity'").get() !== undefined;
  const rows = built ? db.prepare("SELECT task_id, ts FROM task_activity").all() : [];
  return new Map(rows.map((r) => [String(r.task_id), String(r.ts)]));
}

const runActivityUpserts = new WeakMap<ReadModelDb, ReadModelStatement>();

/**
 * Each run's newest row of ANY step, per task: `deriveRunState` keeps a run "running" while a row of its own
 * landed inside the liveness bound, and most of those rows (`worker.activity`, `worker.state`) are not facts.
 * Captured 2026-10-02T13:12:49Z: W1-T5073's newest fact row was 12:41:35 and its newest row 12:57:18, so the
 * view read it queued from 13:11:35 while /v1/status read it running. `seq` orders the changes a reader has not seen.
 */
export const RUN_ACTIVITY_PROJECTION: LedgerRowProjection = {
  name: "run_activity",
  version: 1,
  tables: ["run_activity"],
  rowKeys: { run_activity: ["task_id", "run_id"] },
  ddl: `CREATE TABLE IF NOT EXISTS run_activity(task_id TEXT NOT NULL, run_id TEXT NOT NULL, ts_ms INTEGER NOT NULL, ts TEXT NOT NULL,
    seq INTEGER NOT NULL, PRIMARY KEY(task_id, run_id)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS run_activity_seq ON run_activity(seq);`,
  markers: ['"run_id":"'],
  apply(db, _line, _id, parse) {
    const row = parse();
    const ts = row?.ts;
    const tsMs = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    if (typeof row?.task_id !== "string" || typeof row.run_id !== "string" || !Number.isFinite(tsMs)) return;
    let upsert = runActivityUpserts.get(db);
    if (!upsert) {
      runActivityUpserts.set(db, upsert = db.prepare(`INSERT INTO run_activity(task_id, run_id, ts_ms, ts, seq)
        VALUES(?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_activity))
        ON CONFLICT(task_id, run_id) DO UPDATE SET ts_ms = excluded.ts_ms, ts = excluded.ts, seq = excluded.seq WHERE excluded.ts_ms > run_activity.ts_ms`));
    }
    upsert.run(row.task_id, row.run_id, tsMs, ts as string);
  },
};

/** The `worker.activity` fields `deriveRunState` keeps the newest value of, whichever row carried it. */
export const RUN_WORKER_FIELDS = ["requested_model", "served_model", "provider", "worker_role"] as const;
const WORKER_EVENT_KINDS: ReadonlySet<unknown> = new Set(["working", "tool-executing", "message"]);
type RunWorkerStamp = { ms: number; h: string; v?: string };
const runWorkerStatements = new WeakMap<ReadModelDb, { get: ReadModelStatement; put: ReadModelStatement }>();

/**
 * Each run's newest `worker.activity` row, with each of {@link RUN_WORKER_FIELDS} from the newest row carrying
 * it: the model a run asks for changes mid-run, and only those non-fact rows say so. Captured
 * 2026-10-02T15:46:54Z: W1-T1289's 15:20:50 assignment escalated it to opus and its worker.activity rows
 * said so from 15:20:54, while the view kept run.start's sonnet. Newest is by `(ts_ms, h)`, so any read order
 * leaves the same row, and a line applied twice changes nothing.
 */
export const RUN_WORKER_PROJECTION: LedgerRowProjection = {
  name: "run_worker",
  version: 1,
  tables: ["run_worker"],
  rowKeys: { run_worker: ["task_id", "run_id"] },
  ddl: `CREATE TABLE IF NOT EXISTS run_worker(task_id TEXT NOT NULL, run_id TEXT NOT NULL, ts_ms INTEGER NOT NULL, ts TEXT NOT NULL,
    body TEXT NOT NULL, fields TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(task_id, run_id)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS run_worker_seq ON run_worker(seq);`,
  markers: ['"step":"worker.activity"'],
  apply(db, line, id, parse) {
    const row = parse();
    const ts = row?.ts;
    const tsMs = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    const step = row?.step;
    if (step !== "worker.activity" || !row || typeof row.task_id !== "string" || typeof row.run_id !== "string" || !WORKER_EVENT_KINDS.has(row.event_kind) || !Number.isFinite(tsMs)) return;
    let s = runWorkerStatements.get(db);
    if (!s) {
      runWorkerStatements.set(db, s = {
        get: db.prepare("SELECT ts_ms, ts, body, fields FROM run_worker WHERE task_id = ? AND run_id = ?"),
        put: db.prepare(`INSERT INTO run_worker(task_id, run_id, ts_ms, ts, body, fields, seq)
          VALUES(?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_worker))
          ON CONFLICT(task_id, run_id) DO UPDATE SET ts_ms = excluded.ts_ms, ts = excluded.ts, body = excluded.body, fields = excluded.fields, seq = excluded.seq`),
      });
    }
    const held = s.get.get(row.task_id, row.run_id);
    const was = (held ? JSON.parse(String(held.fields)) : {}) as Record<string, RunWorkerStamp>;
    const me: RunWorkerStamp = { ms: tsMs, h: String(id.h) };
    const after = (b: RunWorkerStamp | undefined): boolean => !b || me.ms > b.ms || (me.ms === b.ms && id.h > BigInt(b.h));
    const newest = after(was["@"]);
    const fields: Record<string, RunWorkerStamp> = { "@": newest ? me : was["@"]! };
    let moved = newest;
    for (const f of RUN_WORKER_FIELDS) {
      const value = row[f];
      if (typeof value === "string" && after(was[f])) {
        fields[f] = { v: value, ...me };
        moved = true;
      } else if (was[f]) fields[f] = was[f];
    }
    if (!moved) return;
    const [at, atText, body] = newest ? [tsMs, ts as string, line] : [Number(held!.ts_ms), String(held!.ts), String(held!.body)];
    s.put.run(row.task_id, row.run_id, at, atText, body, JSON.stringify(fields));
  },
};

/** Each run's newest worker fields, as one row of its newest `worker.activity` carrying them, from {@link RUN_WORKER_PROJECTION}. */
export function runWorkerRow(body: string, fields: string): Record<string, unknown> {
  const row = JSON.parse(body) as Record<string, unknown>;
  const newest = JSON.parse(fields) as Record<string, RunWorkerStamp>;
  for (const f of RUN_WORKER_FIELDS) if (newest[f]?.v !== undefined) row[f] = newest[f].v;
  return row;
}

/**
 * Serve's own diagnostics, which it writes into the ledger it projects (W1-T5884). A committed batch
 * whose fresh rows are ALL these is still projected and checkpointed, but does not advance
 * `generation`: advancing it made `now@core` due on its own telemetry, a rebuild loop. Each member is
 * diagnostic-only: not an {@link isFactStep} step, no `task_id`/`run_id` for the task, run or recent
 * projections, outside the repo index's markers, and no view reads it back (only the unread
 * activity ring keeps it).
 * - `read_model.slow_view`: a view build that overran its pass (read-model-worker `build`).
 * - `read_model.materialize_deferred`: the units a pass had no time for (read-model-worker `materialize`).
 * - `read_model.now_slow_stage`: one now build stage over its bound (now-view `step`).
 * - `view.emitted`: the per-key publish latency sample (view-events).
 */
export const SERVE_DIAGNOSTIC_STEPS: ReadonlySet<string> = new Set([
  "read_model.slow_view", "read_model.materialize_deferred", "read_model.now_slow_stage", "view.emitted",
]);

/** Every projection a store carries; a view that needs a table no projection keeps adds one here. */
export const LEDGER_ROW_PROJECTIONS: readonly LedgerRowProjection[] = [REPO_ROW_PROJECTION, ACTIVITY_RING_PROJECTION, TASK_ACTIVITY_PROJECTION, RUN_ACTIVITY_PROJECTION, RUN_WORKER_PROJECTION, RECENT_ROW_PROJECTION];

export interface LedgerProjectorOptions {
  /** The instance's state dir: the one holding its live ledger and rotation archives. */
  ledgerDir: string;
  db: ReadModelDb;
  lease: ReadModelLease;
  clock?: Clock;
  factStep?: (step: string) => boolean;
  chunkBytes?: number;
  /** Runs inside each transaction after its rows and before its checkpoint (the crash tests' seam). */
  beforeCheckpoint?: (source: string) => void;
  /** Runs after an archive descriptor is opened and identified, before its contents are read. */
  beforeArchiveRead?: (path: string) => void;
  projections?: readonly LedgerRowProjection[];
  /** Runs after each committed transaction: the worker's heartbeat, so a long catch-up is never read as silence. */
  onCommit?: (source: string, lines: number) => void;
  /**
   * W1-T17630: watches the ledger dir for entry names; absent, the directory-mtime gate alone decides each listing. A
   * busy state dir moves its mtime several times a second for files that are not rotations, so a watched projector lists
   * only when a `ledger.*` name other than the live file moved, and still every {@link DIR_GATE_RELIST_MS}.
   */
  watch?: LedgerDirWatch;
}

/** Calls `onName` for each entry event in `dir` (null when the platform names none) and `onError` once it stops. */
export type LedgerDirWatch = (dir: string, onName: (name: string | null) => void, onError: (error: Error) => void) => { close(): void };

/** The production {@link LedgerDirWatch}: `fs.watch` (inotify on Linux), unref'd so it never holds a process open. */
export const watchLedgerDir: LedgerDirWatch = (dir, onName, onError) => {
  const watcher = watchDir(dir, { persistent: false }, (_event, name) => onName(name === null ? null : String(name)));
  watcher.on("error", onError);
  return watcher;
};

export interface ProjectorTickResult {
  /** False when the directory-mtime gate skipped the rotation listing. */
  listed: boolean;
  archivesRead: number;
  liveBytes: number;
  /** True when the live file was replaced (a rotation) and re-read from byte 0. */
  liveRestarted: boolean;
  lines: number;
  fresh: number;
  duplicates: number;
  facts: number;
  quarantined: number;
  torn: number;
  transactions: number;
  /** Archives that could not be read this tick; each is retried on the next one. */
  unread: string[];
  /** True when the tick stopped at its budget with rows still to apply: the next tick resumes. */
  pending: boolean;
  /** Source bytes (compressed, for an archive) this tick consumed, and those still unapplied when it stopped. */
  sourceBytes: number;
  backlogBytes: number;
  /** Read archives whose pre-head checkpoint was given its head this tick, without a re-read. */
  upgraded: number;
}

export interface LedgerProjector {
  /**
   * Applies what the ledger has beyond the checkpoints. With `budgetMs`, no new transaction starts
   * once the budget is spent (the first always runs), and each is sized from the measured rows per
   * ms to fit what is left, so a backlog becomes many short ticks. Without it, everything is applied.
   */
  tick(budget?: { budgetMs: number }): ProjectorTickResult;
  /** Stops the ledger dir watch, if any; the projector still ticks on the directory-mtime gate. */
  close(): void;
}

/** A read archive whose checkpoint predates heads, given its head without re-reading it. */
type ArchiveUpgrade = { name: string; ino: string; size: number; fp: string };

interface Checkpoint {
  ino: string;
  size: number;
  off: number;
  fp: string | null;
}

/**
 * An archive whose head matched a fully applied checkpoint, as `stat` saw that file. A later listing skips it while its
 * checkpoint row and its stat are unchanged: a state dir whose mtime moves several times a second (the live ledger and its
 * sidecars) otherwise re-opened every archive on every tick. Any replacement under the name moves `ino` or `ctime`
 * (which no writer can set), and an in-place rewrite moves `mtime` and `ctime`.
 */
interface AppliedArchive {
  stat: string;
  checkpoint: Checkpoint;
}

function statIdentity(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function sameCheckpoint(a: Checkpoint, b: Checkpoint): boolean {
  return a.ino === b.ino && a.size === b.size && a.off === b.off && a.fp === b.fp;
}

/** Hash of the first and last {@link FINGERPRINT_BYTES} before `upTo`: a replaced file fails it. */
function fingerprint(fd: number, upTo: number): string {
  const hash = createHash("sha1");
  for (const from of [0, Math.max(0, upTo - FINGERPRINT_BYTES)]) {
    const len = Math.min(FINGERPRINT_BYTES, upTo - from);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, from);
    hash.update(buf);
  }
  return hash.digest("hex");
}

/** Hash of an archive's first {@link FINGERPRINT_BYTES}: with its size, the identity of an immutable file. */
function headFingerprint(fd: number, size: number): string {
  const buf = Buffer.alloc(Math.min(FINGERPRINT_BYTES, size));
  readSync(fd, buf, 0, buf.length, 0);
  return createHash("sha1").update(buf).digest("hex");
}

function parseRow(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return row !== null && typeof row === "object" && !Array.isArray(row) ? (row as Record<string, unknown>) : undefined;
  } catch {
    // deliberate: a malformed complete line is counted torn by the caller, as the union reader does.
    return undefined;
  }
}

export function createLedgerProjector(opts: LedgerProjectorOptions): LedgerProjector {
  const { db, lease, ledgerDir } = opts;
  const clock = opts.clock ?? systemClock;
  const factStep = opts.factStep ?? isFactStep;
  const chunkBytes = opts.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  const projections = opts.projections ?? LEDGER_ROW_PROJECTIONS;
  let projectionsBuilt = false;
  const sql = {
    seen: db.prepare("INSERT OR IGNORE INTO seen(ts_ms, h) VALUES(?, ?)"),
    fact: db.prepare("INSERT INTO fact(ts, ts_ms, step, task_id, run_id, body) VALUES(?, ?, ?, ?, ?, ?)"),
    alias: db.prepare("INSERT OR IGNORE INTO fact_alias(task, seq) VALUES(?, last_insert_rowid())"),
    quarantine: db.prepare("INSERT INTO quarantine(ts_ms, h, ts, step, ingested_ms, body) VALUES(?, ?, ?, ?, ?, ?)"),
    checkpoint: db.prepare(`INSERT INTO source_file(name, ino, size, off, fp) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET ino = excluded.ino, size = excluded.size, off = excluded.off, fp = excluded.fp`),
    generation: db.prepare("UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k = 'generation'"),
    checkpoints: db.prepare("SELECT name, ino, size, off, fp FROM source_file"),
    forget: db.prepare("DELETE FROM source_file WHERE name = ?"),
  };
  let gateMtimeMs: number | undefined;
  let listedAt = Number.NEGATIVE_INFINITY;
  /** When every archive's head was last re-read regardless of its stat ({@link DIR_GATE_RELIST_MS}). */
  let verifiedAt = Number.NEGATIVE_INFINITY;
  const applied = new Map<string, AppliedArchive>();
  let watcher: { close(): void } | undefined;
  let watchState: "unstarted" | "watching" | "stopped" = opts.watch ? "unstarted" : "stopped";
  /** Whether a rotation name moved since the last complete listing: true until a watch has seen one. */
  let rotationsMoved = true;
  /** Rows applied per ms in the last timed transaction; unknown until one took measurable time. */
  let linesPerMs: number | undefined;
  let deadline = Number.POSITIVE_INFINITY;
  /** Whether the open transaction applied a fresh row that is not one of {@link SERVE_DIAGNOSTIC_STEPS}. */
  let advances = false;

  /** Out of budget: every tick applies at least one transaction, so a backlog always moves. */
  function spent(c: ProjectorTickResult): boolean {
    return c.transactions > 0 && clock.now() >= deadline;
  }

  /** Where the next transaction ends: the whole range, or as many lines as fit what is left of the budget. */
  function rangeEnd(buf: Buffer, from: number, to: number, c: ProjectorTickResult): number {
    if (deadline === Number.POSITIVE_INFINITY) return to;
    // An unmeasured rate is calibrated on a small transaction: a whole archive in one, on a starved
    // host, outlasted the silent-worker watchdog, and every respawn began that same transaction again.
    let lines = linesPerMs === undefined ? MIN_TRANSACTION_LINES : Math.max(c.transactions === 0 ? MIN_TRANSACTION_LINES : 1, Math.floor(linesPerMs * (deadline - clock.now())));
    let at = from;
    while (lines-- > 0) {
      const nl = buf.indexOf(0x0a, at);
      if (nl < 0 || nl >= to) return to;
      at = nl + 1;
    }
    return at;
  }

  /**
   * W1-T20444: removes the facts of every step the code stopped keeping, in one pass for each change of the set. Left in place,
   * the consistency oracle removes them a few per slice for days, and each removal can discard a saved board. A priced row stays: {@link isFactRow}.
   */
  function dropUnkeptFacts(): void {
    const kept = JSON.stringify([...NAMED_FACT_STEPS].sort());
    if (db.meta(FACT_STEPS_CUT_META) === kept) return;
    withWriteTransaction(db, lease, () => {
      const drop = db.prepare("DELETE FROM fact WHERE step = ? AND coalesce(json_type(body, '$.cost_usd'), '') NOT IN ('integer', 'real')");
      let dropped = 0;
      for (const { step } of db.prepare(STORED_STEPS).all()) if (!factStep(String(step))) dropped += Number(drop.run(step as string).changes);
      if (dropped > 0) sql.generation.run();
      db.prepare("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(FACT_STEPS_CUT_META, kept);
    });
  }

  /** Creates each projection's tables; one this store has not built empties the store so the tick re-reads it all. */
  function buildProjections(): void {
    const versions = [{ name: "fact", version: FACT_SET_VERSION }, ...projections];
    const stale = versions.filter((p) => db.prepare("SELECT v FROM meta WHERE k = ?").get(`projection:${p.name}`)?.v !== String(p.version));
    if (stale.length > 0) {
      withWriteTransaction(db, lease, () => {
        for (const p of projections) db.exec(p.ddl);
        if (Number(db.prepare("SELECT count(*) AS n FROM source_file").get()?.n) > 0) {
          for (const table of ["seen", "fact", "fact_alias", "quarantine", "source_file", ...projections.flatMap((p) => p.tables)]) db.exec(`DELETE FROM ${table}`);
        }
        for (const p of stale) db.prepare("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(`projection:${p.name}`, String(p.version));
      });
    }
    // A store just emptied re-reads every row, and one that never dated its steps cannot tell which are new: both start at 0.
    const known = stale.length > 0 ? undefined : storedFactSteps(db);
    const steps = JSON.stringify(Object.fromEntries([...NAMED_FACT_STEPS].sort().map((step) => [step, known ? known[step] ?? clock.now() : 0])));
    if (steps !== db.meta(FACT_STEPS_META)) {
      withWriteTransaction(db, lease, () => db.prepare("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(FACT_STEPS_META, steps));
    }
    dropUnkeptFacts();
    if (!factAliasReady(db)) {
      withWriteTransaction(db, lease, () => {
        db.exec(FACT_ALIAS_BACKFILL);
        db.prepare("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(FACT_ALIAS_META, FACT_ALIAS_BACKFILLED);
      });
    }
    projectionsBuilt = true;
  }

  function applyText(text: string, now: number, c: ProjectorTickResult): void {
    for (let start = 0, nl = text.indexOf("\n"); nl >= 0; start = nl + 1, nl = text.indexOf("\n", start)) {
      const line = text.slice(start, nl).trim();
      if (!line) continue;
      c.lines++;
      const id = ledgerLineIdentity(line);
      if (sql.seen.run(id.tsMs, id.h).changes === 0) {
        c.duplicates++;
        continue;
      }
      c.fresh++;
      const at = line.indexOf(STEP_KEY);
      const scanned = at < 0 ? "" : line.slice(at + STEP_KEY.length, line.indexOf('"', at + STEP_KEY.length));
      // A second `"step":"` means the first may be nested, so only a parse can name the row's step.
      const ambiguous = at >= 0 && line.includes(STEP_KEY, at + STEP_KEY.length);
      // Only a step named unambiguously counts as serve's own diagnostic; any other fresh row may be one a view reads.
      if (ambiguous || !SERVE_DIAGNOSTIC_STEPS.has(scanned)) advances = true;
      if (id.tsMs > now + FUTURE_ROW_TOLERANCE_MS) {
        sql.quarantine.run(id.tsMs, id.h, id.ts, scanned, now, line);
        c.quarantined++;
        continue;
      }
      let parsed: { row?: Record<string, unknown> } | undefined;
      const parse = (): Record<string, unknown> | undefined => (parsed ??= { row: parseRow(line) }).row;
      for (const p of projections) if (p.markers.some((marker) => line.includes(marker))) p.apply(db, line, id, parse);
      if (!ambiguous && !(at >= 0 && factStep(scanned)) && !line.includes(COST_KEY)) continue;
      const row = parse();
      if (!row) {
        c.torn++;
        continue;
      }
      if (!isFactRow(row, factStep)) continue;
      const task = typeof row.task_id === "string" ? row.task_id : typeof row.task === "string" ? row.task : null;
      sql.fact.run(id.ts, id.tsMs, row.step, task, typeof row.run_id === "string" ? row.run_id : null, line);
      if (typeof row.task_id === "string" && typeof row.task === "string" && row.task !== row.task_id) sql.alias.run(row.task);
      c.facts++;
    }
  }

  function commit(source: string, c: ProjectorTickResult, apply: () => void, checkpoint: Checkpoint): void {
    const started = clock.now();
    const linesBefore = c.lines;
    withWriteTransaction(db, lease, () => {
      const freshBefore = c.fresh;
      advances = false;
      apply();
      for (const p of projections) p.settle?.(db);
      opts.beforeCheckpoint?.(source);
      sql.checkpoint.run(source, checkpoint.ino, checkpoint.size, checkpoint.off, checkpoint.fp);
      // A batch of only serve diagnostics changes nothing a view reads (W1-T5884). One with no fresh
      // row still advances: a re-read is the progress the stall watchdog counts by this generation.
      if (advances || c.fresh === freshBefore) sql.generation.run();
    });
    c.transactions++;
    opts.onCommit?.(source, c.lines - linesBefore);
    // A transaction too fast to time is measured as 1 ms: skipping it would pin a collapsed estimate forever.
    if (c.lines > linesBefore) linesPerMs = (c.lines - linesBefore) / Math.max(1, clock.now() - started);
  }

  /** The decompressed length of an archive stopped mid-file; undefined for one read whole. */
  function partialLength(prev: Checkpoint): number | undefined {
    return prev.fp !== null && prev.fp.startsWith(PARTIAL_ARCHIVE) ? Number(prev.fp.slice(PARTIAL_ARCHIVE.length).split(":")[0]) : undefined;
  }

  /**
   * Whether a checkpoint describes these bytes: same size and head. A checkpoint written before
   * archives carried a head (`fp` null when read whole, `partial:<length>` mid-file) is matched by
   * name and size and given its head on first touch: re-reading every such archive re-applied the
   * whole corpus, ~5M rows on the host, on each boot.
   */
  function sameArchive(prev: Checkpoint, head: string, size: number): boolean {
    if (prev.size !== size || prev.fp === null) return prev.size === size && prev.off === size;
    if (isLegacyPartial(prev.fp)) return true;
    return prev.fp === `${ARCHIVE_HEAD}${head}` || (prev.fp.startsWith(PARTIAL_ARCHIVE) && prev.fp.endsWith(`:${head}`));
  }

  function isLegacyPartial(fp: string): boolean {
    return fp.startsWith(PARTIAL_ARCHIVE) && !fp.includes(":", PARTIAL_ARCHIVE.length);
  }

  /** The part of an archive not yet applied, in source bytes; a partial one is prorated. */
  function archiveBacklog(prev: Checkpoint | undefined, head: string, size: number): number {
    if (!prev || !sameArchive(prev, head, size)) return size;
    const length = partialLength(prev);
    return length === undefined ? 0 : Math.round(size * (1 - prev.off / length));
  }

  function ingestArchive(entry: LedgerCorpusEntry, known: Map<string, Checkpoint>, now: number, c: ProjectorTickResult, upgrades: ArchiveUpgrade[]): boolean {
    const name = basename(entry.path);
    let data: Buffer;
    let ino: string;
    let size: number;
    let head: string;
    let stat: string;
    let fd: number | undefined;
    const prev = known.get(name);
    applied.delete(name);
    try {
      fd = openSync(entry.path, "r");
      const st = fstatSync(fd, { bigint: true });
      ino = String(st.ino);
      size = Number(st.size);
      head = headFingerprint(fd, size);
      if (archiveBacklog(prev, head, size) === 0) {
        const upgrade = prev!.fp === null ? { name, ino, size, fp: `${ARCHIVE_HEAD}${head}` } : undefined;
        if (upgrade) upgrades.push(upgrade);
        applied.set(name, { stat: statIdentity(st), checkpoint: upgrade ? { ino, size, off: size, fp: upgrade.fp } : prev! });
        return true; // a rotation is immutable once named
      }
      stat = statIdentity(st);
      if (spent(c)) {
        c.pending = true;
        c.backlogBytes += archiveBacklog(prev, head, size);
        return false;
      }
      opts.beforeArchiveRead?.(entry.path);
      const raw = readFileSync(fd);
      data = entry.form === "gzip" ? gunzipSync(raw) : raw;
      if (data.length > 0 && data[data.length - 1] !== 0x0a) data = Buffer.concat([data, Buffer.from("\n")]);
    } catch (error) {
      // Named in `unread` and retried next tick: a vanished or half-readable archive never wedges the tail.
      c.unread.push(`${name}: ${(error as Error).message}`);
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const partial = prev !== undefined && partialLength(prev) === data.length && sameArchive(prev, head, size) ? prev : undefined;
    let off = partial ? partial.off : 0;
    do {
      if (spent(c)) {
        c.pending = true;
        c.backlogBytes += Math.round(size * (1 - off / data.length));
        return false;
      }
      const from = off;
      const to = rangeEnd(data, from, data.length, c);
      const done = to >= data.length;
      commit(name, c, () => applyText(data.toString("utf8", from, to), now, c), done ? { ino, size, off: size, fp: `${ARCHIVE_HEAD}${head}` } : { ino, size, off: to, fp: `${PARTIAL_ARCHIVE}${data.length}:${head}` });
      c.sourceBytes += Math.round(size * ((to - from) / Math.max(1, data.length)));
      off = to;
    } while (off < data.length);
    c.archivesRead++;
    applied.set(name, { stat, checkpoint: { ino, size, off: size, fp: `${ARCHIVE_HEAD}${head}` } });
    return true;
  }

  /** Whether an archive applied by an earlier listing is still that file under that checkpoint, by `stat` alone. */
  function stillApplied(entry: LedgerCorpusEntry, known: Map<string, Checkpoint>): boolean {
    const name = basename(entry.path);
    const was = applied.get(name);
    const prev = known.get(name);
    if (!was || !prev || !sameCheckpoint(prev, was.checkpoint)) return false;
    try {
      return statIdentity(statSync(entry.path, { bigint: true })) === was.stat;
    } catch {
      // deliberate: an archive `stat` cannot see is opened, and that open names the failure in `unread`.
      return false;
    }
  }

  function stopWatch(): void {
    watchState = "stopped";
    watcher?.close();
    watcher = undefined;
  }

  function startWatch(): void {
    if (watchState !== "unstarted") return;
    try {
      watcher = opts.watch!(ledgerDir, (name) => {
        if (name === null || (name.startsWith("ledger.") && name !== LEDGER_FILENAME)) rotationsMoved = true;
      }, () => {
        rotationsMoved = true;
        stopWatch();
      });
      watchState = "watching";
    } catch {
      // Carried, not erased: an unwatchable dir keeps today's directory-mtime gate, which lists on every move.
      stopWatch();
    }
  }

  function listRotations(known: Map<string, Checkpoint>, now: number, c: ProjectorTickResult): void {
    startWatch();
    const watching = watchState === "watching";
    if (watching && !rotationsMoved && now - listedAt < DIR_GATE_RELIST_MS) return;
    const dirMtimeMs = statSync(ledgerDir).mtimeMs;
    if (!watching && gateMtimeMs !== undefined && dirMtimeMs === gateMtimeMs && now - listedAt < DIR_GATE_RELIST_MS) return;
    rotationsMoved = false;
    c.listed = true;
    listedAt = now;
    if (now - verifiedAt >= DIR_GATE_RELIST_MS) {
      applied.clear();
      verifiedAt = now;
    }
    const names = readdirSync(ledgerDir);
    let complete = true;
    const upgrades: ArchiveUpgrade[] = [];
    for (const entry of ledgerRotationEntries(names, ledgerDir)) {
      if (!stillApplied(entry, known)) complete = ingestArchive(entry, known, now, c, upgrades) && complete;
    }
    const present = new Set(names);
    for (const name of applied.keys()) if (!present.has(name)) applied.delete(name);
    const gone = [...known.keys()].filter((name) => !present.has(name));
    if (gone.length > 0 || upgrades.length > 0) {
      withWriteTransaction(db, lease, () => {
        gone.forEach((name) => sql.forget.run(name));
        for (const u of upgrades) sql.checkpoint.run(u.name, u.ino, u.size, u.size, u.fp);
      });
      c.upgraded += upgrades.length;
    }
    // Close the gate only on a settled mtime: a change inside the same timestamp tick would not move it.
    gateMtimeMs = complete && now - dirMtimeMs > DIR_GATE_SETTLE_MS ? dirMtimeMs : undefined;
    if (!complete) rotationsMoved = true;
  }

  function tailLive(known: Map<string, Checkpoint>, now: number, c: ProjectorTickResult): void {
    const path = join(ledgerDir, LEDGER_FILENAME);
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return; // no live file yet: nothing to tail
      throw error;
    }
    try {
      const st = fstatSync(fd, { bigint: true });
      const ino = String(st.ino);
      const size = Number(st.size);
      const prev = known.get(LEDGER_FILENAME);
      if (prev && prev.ino === ino && prev.off === size) return;
      // A rotation replaces the live file by rename (a new inode); a same-inode rewrite fails the fingerprint.
      const resumable = prev !== undefined && prev.ino === ino && prev.off <= size && prev.fp === fingerprint(fd, prev.off);
      let off = resumable ? prev.off : 0;
      c.liveRestarted = prev !== undefined && !resumable;
      for (let want = chunkBytes; off < size;) {
        if (spent(c)) {
          c.pending = true;
          c.backlogBytes += size - off;
          break;
        }
        const buf = Buffer.alloc(Math.min(want, size - off));
        readSync(fd, buf, 0, buf.length, off);
        const lastNl = buf.lastIndexOf(0x0a);
        if (lastNl < 0) {
          if (off + buf.length >= size) break; // a torn tail waits for its writer's newline
          want *= 2;
          continue;
        }
        const end = rangeEnd(buf, 0, lastNl + 1, c);
        const next = off + end;
        commit(LEDGER_FILENAME, c, () => applyText(buf.toString("utf8", 0, end), now, c), { ino, size, off: next, fp: fingerprint(fd, next) });
        c.liveBytes += end;
        c.sourceBytes += end;
        off = next;
        want = chunkBytes;
      }
    } finally {
      closeSync(fd);
    }
  }

  return {
    tick(budget?: { budgetMs: number }): ProjectorTickResult {
      if (!projectionsBuilt) buildProjections();
      const now = clock.now();
      deadline = budget ? now + budget.budgetMs : Number.POSITIVE_INFINITY;
      const c: ProjectorTickResult = {
        listed: false, archivesRead: 0, liveBytes: 0, liveRestarted: false, lines: 0, fresh: 0, duplicates: 0,
        facts: 0, quarantined: 0, torn: 0, transactions: 0, unread: [], pending: false, sourceBytes: 0, backlogBytes: 0, upgraded: 0,
      };
      const known = new Map<string, Checkpoint>();
      for (const row of sql.checkpoints.all()) {
        known.set(String(row.name), { ino: String(row.ino), size: Number(row.size), off: Number(row.off), fp: row.fp === null ? null : String(row.fp) });
      }
      listRotations(known, now, c);
      tailLive(known, now, c);
      return c;
    },
    close: stopWatch,
  };
}

/** An order-independent digest of everything the projector derived: two stores built from the
 *  same ledger by any path (rebuild, resume, incremental) digest equal. */
export function readModelDigest(db: ReadModelDb): string {
  const hash = createHash("sha256");
  const queries = [
    "SELECT 'seen' AS t, ts_ms, h FROM seen ORDER BY ts_ms, h",
    "SELECT 'fact' AS t, ts, step, task_id, run_id, body FROM fact ORDER BY ts_ms, body",
    "SELECT 'quarantine' AS t, ts_ms, h, step, body FROM quarantine ORDER BY ts_ms, h",
  ];
  for (const query of queries) {
    for (const row of db.prepare(query, { bigInts: true }).iterate()) {
      hash.update(JSON.stringify(row, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));
      hash.update("\n");
    }
  }
  return hash.digest("hex");
}
