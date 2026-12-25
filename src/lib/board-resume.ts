/**
 * W1-T18574: a board's fold of the fact store, saved so that a restarted views thread resumes it.
 *
 * The heavy view lane ends after ten minutes without a reader, and a board that starts again read every fact row to
 * rebuild what its retention rules hold (48-102 s on core, 2026-12-23/24). The saved state is that fold and the fact
 * position it stands at, committed in one fenced transaction, as `agent_fold` does for the agent view. It lives in the
 * store it was read from: nothing of it is in memory while the lane sleeps, and a rebuilt store starts without one.
 *
 * A saved state is used only when the code that made it is the code that reads it, and when the facts under it still
 * have the same count, seqs and times (the consistency oracle deletes and re-adds rows). Anything else reads in full.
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

/** The fact rows up to `through`, as their count, seq sum and time sum: index-only, no body is read. */
function factsDigest(db: ReadModelDb, through: number): string {
  const r = db.prepare(`SELECT count(*) AS n, sum(seq) AS s, sum(ts_ms % ${DIGEST_MOD}) AS t FROM fact INDEXED BY fact_step WHERE +seq <= ?`).get(through);
  return `${Number(r?.n ?? 0)}:${Number(r?.s ?? 0)}:${Number(r?.t ?? 0)}`;
}

/** The code a saved state was made by; undefined when nothing is saved. Its own rows are not read. */
export function savedBoardCode(db: ReadModelDb): string | undefined {
  if (db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'board_resume'").get() === undefined) return undefined;
  return db.prepare("SELECT code FROM board_resume WHERE id = 0").get()?.code as string | undefined;
}

/** Commits `state` as of fact `through`; returns its stored size. A writer that lost its lease throws and writes nothing. */
export function writeBoardResume(db: ReadModelDb, lease: ReadModelLease, code: string, through: number, state: unknown): number {
  const blob = gzipSync(serialize(state), { level: 1 });
  const facts = factsDigest(db, through);
  withWriteTransaction(db, lease, () => {
    db.exec(BOARD_RESUME_DDL);
    db.prepare(`INSERT INTO board_resume(id, code, through, facts, state) VALUES(0, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET code = excluded.code, through = excluded.through, facts = excluded.facts, state = excluded.state`).run(code, through, facts, blob);
  });
  return blob.length;
}

export type BoardResumeRead = { ok: true; through: number; state: unknown } | { ok: false; reason: "none" | "code_moved" | "facts_moved" | "unreadable"; error?: string };

/** The saved state when it may be resumed, or why the board must read in full. */
export function readBoardResume(db: ReadModelDb, code: string): BoardResumeRead {
  if (db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'board_resume'").get() === undefined) return { ok: false, reason: "none" };
  const saved = db.prepare("SELECT code, through, facts FROM board_resume WHERE id = 0").get();
  if (saved === undefined) return { ok: false, reason: "none" };
  if (saved.code !== code) return { ok: false, reason: "code_moved" };
  const through = Number(saved.through);
  if (saved.facts !== factsDigest(db, through)) return { ok: false, reason: "facts_moved" };
  try {
    return { ok: true, through, state: deserialize(gunzipSync(db.prepare("SELECT state FROM board_resume WHERE id = 0").get()!.state as Uint8Array)) as unknown };
  } catch (error) {
    // Reported by the caller's log row: a state that does not read is a cold load, not a failed build.
    return { ok: false, reason: "unreadable", error: (error as Error).message };
  }
}
