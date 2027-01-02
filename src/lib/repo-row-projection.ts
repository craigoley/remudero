/**
 * `repo_row`: the repository portfolio's read-model projection (Phase 1 P1-08). It keeps the only rows the per-repo
 * telemetry reads, compacted and de-duplicated, so the repositories view summarizes a week without parsing the ledger.
 * W1-T5063: the in-memory ledger index that once also served `/v1/repos` is retired; this projection is what remains.
 */

type Row = Record<string, unknown>;

/** Substrings a kept row's text must carry; every other line skips its parse. */
const KEPT_STEP_MARKERS = ['"step":"run.start"', '"step":"verdict', '"step":"worker.assignment"', '"billing_mode":"'];
const DAEMON_MARKER = '"step":"daemon.';
const KEPT_FIELDS = [
  "ts", "step", "run_id", "task_id", "repo", "verdict", "billing_mode", "total_cost_usd", "tokens",
  "served_model",
] as const;

/** An assignment row's canonical selected model and every provider window reading it carried. A row already
 *  compacted carries both as its own fields. */
export function assignmentFacts(row: Row): { model?: string; windows: Row[] } {
  if (Array.isArray(row.windows) || typeof row.assigned_model === "string") {
    return { ...(typeof row.assigned_model === "string" ? { model: row.assigned_model } : {}), windows: Array.isArray(row.windows) ? (row.windows as Row[]) : [] };
  }
  const assignment = row.worker_assignment as { selected?: { model?: unknown }; candidates?: unknown } | undefined;
  const windows: Row[] = [];
  for (const candidate of Array.isArray(assignment?.candidates) ? (assignment.candidates as Row[]) : []) {
    for (const w of Array.isArray(candidate?.windows) ? (candidate.windows as Row[]) : []) {
      windows.push({ provider: candidate.provider, name: w?.name, usedPercent: w?.usedPercent, resetsAt: w?.resetsAt });
    }
  }
  return { ...(typeof assignment?.selected?.model === "string" ? { model: assignment.selected.model } : {}), windows };
}

function compact(row: Row): Row {
  const out: Row = {};
  for (const key of KEPT_FIELDS) if (row[key] !== undefined) out[key] = row[key];
  if (row.step !== "worker.assignment") return out;
  const facts = assignmentFacts(row);
  if (facts.model !== undefined) out.assigned_model = facts.model;
  if (facts.windows.length > 0) out.windows = facts.windows;
  return out;
}

type ProjectionDb = { prepare(sql: string): { run(...params: Array<string | number | bigint | null>): unknown } };

const repoRowStatements = new WeakMap<object, { row: { run(...params: Array<string | number | bigint | null>): unknown }; beat: { run(...params: Array<string | number | bigint | null>): unknown } }>();

/**
 * The same rows as a read-model projection (Phase 1 P1-08): `repo_row` holds each kept row compacted, and `instance_heartbeat` the newest `daemon.*` stamp. The ledger
 * projector applies it to each fresh line inside the transaction that checkpoints the line, so a row lands once.
 */
export const REPO_ROW_PROJECTION = {
  name: "repo_row",
  version: 1,
  tables: ["repo_row", "instance_heartbeat"],
  ddl: `CREATE TABLE IF NOT EXISTS repo_row(ts_ms INTEGER NOT NULL, h INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ts_ms, h)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS instance_heartbeat(k TEXT PRIMARY KEY, last_ms INTEGER NOT NULL) WITHOUT ROWID;`,
  markers: [...KEPT_STEP_MARKERS, DAEMON_MARKER],
  apply(db: ProjectionDb, line: string, id: { h: bigint }, parse: () => Row | undefined): void {
    const row = parse();
    const tsMs = Date.parse(typeof row?.ts === "string" ? row.ts : "");
    if (row === undefined || !Number.isFinite(tsMs)) return;
    let sql = repoRowStatements.get(db);
    if (!sql) {
      sql = {
        row: db.prepare("INSERT OR IGNORE INTO repo_row(ts_ms, h, body) VALUES(?, ?, ?)"),
        beat: db.prepare("INSERT INTO instance_heartbeat(k, last_ms) VALUES('daemon', ?) ON CONFLICT(k) DO UPDATE SET last_ms = max(last_ms, excluded.last_ms)"),
      };
      repoRowStatements.set(db, sql);
    }
    if (typeof row.step === "string" && row.step.startsWith("daemon.")) sql.beat.run(tsMs);
    else if (KEPT_STEP_MARKERS.some((marker) => line.includes(marker))) sql.row.run(tsMs, id.h, JSON.stringify(compact(row)));
  },
};

/**
 * How far a ledger projector had read when a summary read its `repo_row` table: the greatest row identity
 * `(ts_ms, h)` it held, in the projector's own key order. `h` is the signed first 8 bytes of sha1(line), in decimal.
 */
export type RepoLedgerWatermark = { tsMs: number; h: string };
