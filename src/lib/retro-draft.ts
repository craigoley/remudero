/**
 * W1-T18445: a retro's finished draft, kept in the state folder until it is published.
 *
 * A container restart can end a retro while its pre-publish check runs. The gathering and writing before that check take
 * about 40 minutes, and on 2026-12-23 restarts threw them away three times. The next automated retro takes the draft up,
 * re-stamps it with its own run id, and repeats only the check.
 *
 * INVARIANT marker-names-what-was-read: the draft carries the marker its own gather earned. A resumed retro saves THAT
 * marker, never the newer window its own gather read, so no run is marked as read that no Architect saw.
 */
import { readFileSync, rmSync } from "node:fs";
import { writeAtomic } from "./fs-race-safe.js";
import type { RetroMarker } from "./retro.js";
import { RETRO_OPEN_PR_MAX_AGE_MS } from "./retro-open-pr-guard.js";
import type { WorkerResult } from "./worker.js";
import { hostWorktreeGit } from "./worktree-git.js";

type Log = (step: string, extra?: Record<string, unknown>) => void;

export interface RetroDraft {
  savedAt: string;
  /** The run that wrote the draft. Its id is in the draft's commit trailer and may be in its text. */
  runId: string;
  /** The marker this draft was gathered from, or null when there was none. */
  priorMarkerTs: string | null;
  /** The marker to save once the draft is published. */
  marker: RetroMarker;
  runsDeferred: number;
  /** The Architect's own commits, as `git format-patch` writes them, without the harness's regenerated files. */
  patch: string;
  /** The Architect's result without its transcript and its spend, which `retro.synthesized` already recorded. */
  worker: WorkerResult;
}

/** The committer of a resumed draft. Each commit keeps its own author. */
const DRAFT_COMMITTER = {
  GIT_COMMITTER_NAME: "remudero-fleet[bot]",
  GIT_COMMITTER_EMAIL: "remudero-fleet[bot]@users.noreply.github.com",
} as const;

const reasonOf = (e: unknown): string => String((e as Error)?.message ?? e);

/** The commits a retro worktree has beyond `base`, as one mailbox. `-k` keeps each subject exactly as written. */
export function retroDraftPatch(worktreePath: string, base = "origin/main"): string {
  return hostWorktreeGit(worktreePath, ["format-patch", "--stdout", "--binary", "--full-index", "-k", `${base}..HEAD`]);
}

/** Keep `draft`. A draft that cannot be saved is reported and never fails the retro that wrote it. */
export function saveRetroDraft(path: string, draft: RetroDraft, log: Log): void {
  const { text: _text, blocks: _blocks, stderr: _stderr, ...worker } = draft.worker;
  const kept: RetroDraft = { ...draft, worker: { ...worker, text: "", blocks: [], stderr: "", costUsd: 0 } };
  try {
    writeAtomic(path, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
    log("retro.draft_saved", { patch_bytes: Buffer.byteLength(draft.patch) });
  } catch (e) {
    // The retro in hand still publishes. Only a restart before that would cost the draft.
    log("retro.draft_unsaved", { error: reasonOf(e) });
  }
}

/** Forget the draft. An absent file is not an error. */
export function dropRetroDraft(path: string, reason: string, log: Log, extra: Record<string, unknown> = {}): void {
  try {
    readFileSync(path);
  } catch {
    return; // Nothing is kept, so nothing is dropped.
  }
  rmSync(path, { force: true });
  log("retro.draft_dropped", { reason, ...extra });
}

function parseDraft(raw: string): RetroDraft | undefined {
  let draft: Partial<RetroDraft> | null;
  try {
    draft = JSON.parse(raw) as Partial<RetroDraft> | null;
  } catch {
    return undefined; // A damaged file is reported by the caller as unreadable.
  }
  const whole = typeof draft?.patch === "string" && draft.patch !== "" && typeof draft.runId === "string" && draft.runId !== "" &&
    Number.isFinite(Date.parse(draft.savedAt ?? "")) && typeof draft.marker?.ts === "string" && draft.worker !== undefined;
  return whole ? (draft as RetroDraft) : undefined;
}

/**
 * The kept draft this retro may take up, or undefined. A draft older than a day, or gathered from another marker (a
 * retro was published since), is dropped with its reason.
 */
export function readRetroDraft(path: string, now: { markerTs: string | undefined; nowMs: number }, log: Log): RetroDraft | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log("retro.draft_dropped", { reason: "unreadable", error: reasonOf(e) });
    return undefined;
  }
  const draft = parseDraft(raw);
  const ageMs = draft ? now.nowMs - Date.parse(draft.savedAt) : undefined;
  const refusal = !draft || ageMs === undefined ? "unreadable"
    : ageMs > RETRO_OPEN_PR_MAX_AGE_MS ? "older-than-a-day"
    : draft.priorMarkerTs !== (now.markerTs ?? null) ? "marker-moved"
    : undefined;
  if (refusal === undefined) return draft;
  dropRetroDraft(path, refusal, log, { ...(draft ? { draft_run_id: draft.runId, age_ms: ageMs } : {}) });
  return undefined;
}

/**
 * Put the draft's commits on `worktreePath`, a fresh worktree of current main, under `runId`. False when main changed the
 * same lines or already holds the text: the draft is dropped and the worktree is back at its base.
 */
export function applyRetroDraft(
  draft: RetroDraft, target: { path: string; worktreePath: string; runId: string }, log: Log,
): boolean {
  const { worktreePath, runId } = target;
  const base = hostWorktreeGit(worktreePath, ["rev-parse", "HEAD"]).trim();
  let refusal: { reason: string; error?: string } | undefined;
  try {
    hostWorktreeGit(worktreePath, ["am", "-k", "--3way", "--whitespace=nowarn"],
      { input: draft.patch.replaceAll(draft.runId, runId), env: DRAFT_COMMITTER });
    if (hostWorktreeGit(worktreePath, ["rev-parse", "HEAD"]).trim() === base) refusal = { reason: "already-on-main" };
  } catch (e) {
    refusal = { reason: "does-not-apply", error: reasonOf(e).slice(0, 500) };
    try {
      hostWorktreeGit(worktreePath, ["am", "--quit"], { env: DRAFT_COMMITTER }); // git needs an identity even to quit
    } catch {
      // Git refused the mailbox before it began, so there is nothing to quit. The reset below restores the tree.
    }
    hostWorktreeGit(worktreePath, ["reset", "--hard", base]);
  }
  if (refusal) {
    dropRetroDraft(target.path, refusal.reason, log, { draft_run_id: draft.runId, ...(refusal.error ? { error: refusal.error } : {}) });
    return false;
  }
  log("retro.draft_resumed", { draft_run_id: draft.runId, draft_saved_at: draft.savedAt, session_id: draft.worker.sessionId });
  return true;
}
