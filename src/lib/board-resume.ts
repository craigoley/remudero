/**
 * W1-T18574: a board's fold of the fact store, saved so that a restarted views thread resumes it.
 *
 * The heavy view lane ends after ten minutes without a reader, and a board that starts again read every fact row to
 * rebuild what its retention rules hold (48-102 s on core, 2026-12-23/24). The saved state is that fold and the fact
 * position it stands at, committed in one fenced transaction, as `agent_fold` does for the agent view. It lives in the
 * store it was read from: nothing of it is in memory while the lane sleeps, and a rebuilt store starts without one.
 *
 * The consistency oracle can remove facts under a save. Its deletion record accounts for the exact change to the
 * prefix digest, and the fold's reader decides whether it can do without those rows.
 */
import { deserialize, serialize } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import { withWriteTransaction, type ReadModelDb, type ReadModelLease } from "./read-model-db.js";

/** A caught-up board saves again after this many further fact rows, so a restart that never slept re-reads at most these. */
export const BOARD_RESUME_SAVE_ROWS = 100_000;
/** Each ts_ms is reduced before it is summed, so the sum stays an exact double. */
const DIGEST_MOD = 1_000_003;
const BOARD_RESUME_DDL = `CREATE TABLE IF NOT EXISTS board_resume(id INTEGER PRIMARY KEY CHECK (id = 0), code TEXT NOT NULL,
  through INTEGER NOT NULL, facts TEXT NOT NULL, state BLOB NOT NULL);`;
// The covering index cannot detect body edits. The guard marks unrecorded changes to the saved prefix and
// tracks mutations since the current fold started, including before its first save.
const BOARD_RESUME_GUARD_DDL = `
  CREATE TABLE IF NOT EXISTS board_resume_guard(id INTEGER PRIMARY KEY CHECK (id = 0),
    through INTEGER NOT NULL, revision INTEGER NOT NULL, invalid INTEGER NOT NULL);
  INSERT OR IGNORE INTO board_resume_guard VALUES(0, 0, 0, 0);
  CREATE TABLE IF NOT EXISTS board_resume_removed(seq INTEGER PRIMARY KEY, ts_ms INTEGER NOT NULL, ts TEXT NOT NULL,
    step TEXT NOT NULL, task_id TEXT, body TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS board_resume_delete AFTER DELETE ON fact BEGIN
    UPDATE board_resume_guard SET revision = revision + 1,
      invalid = invalid OR (OLD.seq <= through AND NOT EXISTS (SELECT 1 FROM board_resume_removed WHERE seq = OLD.seq))
      WHERE id = 0;
  END;
  CREATE TRIGGER IF NOT EXISTS board_resume_update AFTER UPDATE ON fact BEGIN
    UPDATE board_resume_guard SET revision = revision + 1, invalid = invalid OR OLD.seq <= through OR NEW.seq <= through
      WHERE id = 0;
  END;
  CREATE TRIGGER IF NOT EXISTS board_resume_insert AFTER INSERT ON fact BEGIN
    UPDATE board_resume_guard SET revision = revision + 1, invalid = 1 WHERE id = 0 AND NEW.seq <= through;
  END;`;

function hasBoardFactGuard(db: ReadModelDb): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_resume_guard'").get() !== undefined;
}

/** Start watching before the first chunk, so a later save cannot certify a fold built across a fact mutation. */
export function watchBoardFacts(db: ReadModelDb, lease: ReadModelLease): number {
  if (!hasBoardFactGuard(db)) withWriteTransaction(db, lease, () => db.exec(BOARD_RESUME_GUARD_DDL));
  return Number(db.prepare("SELECT revision FROM board_resume_guard WHERE id = 0").get()!.revision);
}

/** Called by the consistency oracle in its fenced heal, immediately before it deletes these facts. */
export function recordBoardFactRemovals(db: ReadModelDb, seqs: readonly number[]): void {
  if (seqs.length === 0 || !hasBoardFactGuard(db)) return;
  const record = db.prepare(`INSERT INTO board_resume_removed(seq, ts_ms, ts, step, task_id, body)
    SELECT seq, ts_ms, ts, step, task_id, body FROM fact WHERE seq = ?
      AND seq <= (SELECT through FROM board_resume_guard WHERE id = 0)
    ON CONFLICT(seq) DO NOTHING`);
  for (const seq of seqs) record.run(seq);
}

export interface RemovedBoardFact { seq: number; tsMs: number; step: string; taskId: string | null; body: string }

/** The fact rows up to `through`, as their count, seq sum and time sum: index-only, no body is read. */
function factsDigest(db: ReadModelDb, through: number, removed: readonly RemovedBoardFact[] = []): string {
  const r = db.prepare(`SELECT count(*) AS n, sum(seq) AS s, sum(ts_ms % ${DIGEST_MOD}) AS t FROM fact INDEXED BY fact_step WHERE +seq <= ?`).get(through);
  let n = Number(r?.n ?? 0), s = Number(r?.s ?? 0), t = Number(r?.t ?? 0);
  for (const row of removed) {
    n++;
    s += row.seq;
    t += row.tsMs % DIGEST_MOD;
  }
  return `${n}:${s}:${t}`;
}

/** The code a saved state was made by; undefined when nothing is saved. Its own rows are not read. */
export function savedBoardCode(db: ReadModelDb): string | undefined {
  if (db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'board_resume'").get() === undefined) return undefined;
  return db.prepare("SELECT code FROM board_resume WHERE id = 0").get()?.code as string | undefined;
}

/** W1-T20493: whether the saved board stands a whole save step or more below the newest fact, as after a load that was cut
 *  short. Whoever resumes it first would wait for the rest. Two index reads. */
export function savedBoardTrails(db: ReadModelDb): boolean {
  if (savedBoardCode(db) === undefined) return false;
  const row = db.prepare("SELECT (SELECT through FROM board_resume WHERE id = 0) AS through, (SELECT max(seq) FROM fact) AS high").get()!;
  return Number(row.high ?? 0) - Number(row.through) >= BOARD_RESUME_SAVE_ROWS;
}

/** Returns the committed size, or undefined if the store changed while the fold was being built. */
export function writeBoardResume(db: ReadModelDb, lease: ReadModelLease, code: string, through: number, revision: number, state: unknown): number | undefined {
  const watched = db.prepare("SELECT revision FROM board_resume_guard WHERE id = 0");
  if (watched.get()?.revision !== revision) return undefined;
  const blob = gzipSync(serialize(state), { level: 1 });
  return withWriteTransaction(db, lease, () => {
    if (watched.get()?.revision !== revision) return undefined;
    db.exec(BOARD_RESUME_DDL);
    db.prepare(`INSERT INTO board_resume(id, code, through, facts, state) VALUES(0, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET code = excluded.code, through = excluded.through, facts = excluded.facts, state = excluded.state`)
      .run(code, through, factsDigest(db, through), blob);
    db.exec("DELETE FROM board_resume_removed");
    db.prepare("UPDATE board_resume_guard SET through = ?, invalid = 0 WHERE id = 0").run(through);
    return blob.length;
  });
}

type ResumeRefusal = { ok: false; reason: "none" | "code_moved" | "facts_moved" | "unreadable"; error?: string };
type ResumePrefix = { ok: true; through: number; removed: RemovedBoardFact[]; blob: Uint8Array };
export type BoardResumeRead = (Omit<ResumePrefix, "blob"> & { state: unknown }) | ResumeRefusal;

function readResumePrefix(db: ReadModelDb, code: string): ResumePrefix | ResumeRefusal {
  if (db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'board_resume'").get() === undefined) return { ok: false, reason: "none" };
  const saved = db.prepare("SELECT code, through, facts FROM board_resume WHERE id = 0").get();
  if (saved === undefined) return { ok: false, reason: "none" };
  if (saved.code !== code) return { ok: false, reason: "code_moved" };
  if (db.prepare("SELECT invalid FROM board_resume_guard WHERE id = 0").get()!.invalid !== 0) return { ok: false, reason: "facts_moved" };
  const through = Number(saved.through);
  const removed = db.prepare("SELECT seq, ts_ms, step, task_id, body FROM board_resume_removed ORDER BY seq").all().map((row) => ({
    seq: Number(row.seq), tsMs: Number(row.ts_ms), step: String(row.step), taskId: row.task_id as string | null, body: String(row.body),
  }));
  if (saved.facts !== factsDigest(db, through, removed)) return { ok: false, reason: "facts_moved" };
  // SQLite can reuse a deleted tail rowid. Start just after the last surviving fact in the prefix.
  const cursor = removed.at(-1)?.seq === through
    ? Number(db.prepare("SELECT max(seq) AS seq FROM fact WHERE seq <= ?").get(through)!.seq ?? 0)
    : through;
  return { ok: true, through: cursor, removed, blob: db.prepare("SELECT state FROM board_resume WHERE id = 0").get()!.state as Uint8Array };
}

/** Read the save, its deletion record and the fact digest from one SQLite snapshot. */
export function readBoardResume(db: ReadModelDb, code: string): BoardResumeRead {
  db.exec("BEGIN");
  let prefix: ResumePrefix | ResumeRefusal;
  try {
    prefix = readResumePrefix(db, code);
  } finally {
    db.exec("COMMIT");
  }
  if (!prefix.ok) return prefix;
  try {
    const { through, removed, blob } = prefix;
    return { ok: true, through, removed, state: deserialize(gunzipSync(blob)) as unknown };
  } catch (error) {
    // Reported by the caller's log row: a state that does not read is a cold load, not a failed build.
    return { ok: false, reason: "unreadable", error: (error as Error).message };
  }
}
