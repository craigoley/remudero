import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { applyRetroDraft, dropRetroDraft, readRetroDraft, retroDraftPatch, saveRetroDraft, type RetroDraft } from "#src/lib/retro-draft.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SAVED = "2026-12-23T16:00:00.000Z", MARKER = "2026-12-19T06:14:00.000Z";
const OLD_RUN = "RETRO-1798036912215", NEW_RUN = "RETRO-1798046912299";
const DAY = 24 * 60 * 60 * 1000;
const PLAN = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const DRAFTED = PLAN.replace("line 20\n", `line 20\nlearned by ${OLD_RUN}\n`);

const worker = { provider: "claude", sessionId: "s-draft", costUsd: 4.5, numTurns: 9, text: "a long transcript", blocks: [], stderr: "noise",
  subtype: "success", isError: false, model: "opus", effort: "high" } as unknown as WorkerResult;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
}

/** One clone with main at PLAN, and the draft an Architect committed on it. */
function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "retro-draft");
  const repo = join(dir, "repo"), path = join(dir, "state", "retro-draft.json");
  mkdirSync(repo);
  git(repo, "init", "-q", "--initial-branch=main");
  const commit = (cwd: string, text: string, message: string) => {
    writeFileSync(join(cwd, "MASTER-PLAN.md"), text);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", message);
  };
  commit(repo, PLAN, "chore: seed");
  const cut = (name: string) => {
    git(repo, "worktree", "add", "-q", "-b", name, join(dir, name), "main");
    return join(dir, name);
  };
  const first = cut("first");
  commit(first, DRAFTED, `[retro] docs(plan): what the fleet learned\n\nRemudero-Task: ${OLD_RUN}`);
  const rows: Record<string, unknown>[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => void rows.push({ step, ...extra });
  const draft: RetroDraft = { savedAt: SAVED, runId: OLD_RUN, priorMarkerTs: MARKER, runsDeferred: 2,
    marker: { ts: "2026-12-21T00:00:00.000Z", learnings_count: 7, runs_seen: 11 }, patch: retroDraftPatch(first, "main"), worker };
  return { dir, repo, path, commit, cut, rows, log, draft };
}

test("W1-T18445: a kept draft is read back whole, without its transcript or its spend", (t) => {
  const { path, rows, log, draft } = fixture(t);
  saveRetroDraft(path, draft, log);
  const read = readRetroDraft(path, { markerTs: MARKER, nowMs: Date.parse(SAVED) + DAY }, log);
  assert.deepEqual(read, { ...draft, worker: { ...worker, text: "", stderr: "", costUsd: 0 } });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(rows, [{ step: "retro.draft_saved", patch_bytes: Buffer.byteLength(draft.patch) }]);
});

test("W1-T18445: a draft older than a day, from another marker, or damaged is dropped with its reason", (t) => {
  const { path, rows, log, draft } = fixture(t);
  const now = { markerTs: MARKER, nowMs: Date.parse(SAVED) + 1_000 };
  const refused = (at: { markerTs: string | undefined; nowMs: number }) => {
    rows.length = 0;
    assert.equal(readRetroDraft(path, at, log), undefined);
    assert.equal(existsSync(path), false, "a refused draft is gone");
    return rows.map((row) => [row.step, row.reason]);
  };
  saveRetroDraft(path, draft, log);
  assert.deepEqual(refused({ ...now, nowMs: Date.parse(SAVED) + DAY + 1 }), [["retro.draft_dropped", "older-than-a-day"]]);
  saveRetroDraft(path, draft, log);
  assert.deepEqual(refused({ ...now, markerTs: "2026-12-22T00:00:00.000Z" }), [["retro.draft_dropped", "marker-moved"]]);
  saveRetroDraft(path, draft, log);
  assert.deepEqual(refused({ ...now, markerTs: undefined }), [["retro.draft_dropped", "marker-moved"]]);
  for (const damaged of ["{torn", "null", JSON.stringify({ ...draft, patch: "" }), JSON.stringify({ ...draft, savedAt: "yesterday" })]) {
    writeFileSync(path, damaged);
    assert.deepEqual(refused(now), [["retro.draft_dropped", "unreadable"]], damaged.slice(0, 20));
  }
  assert.deepEqual(refused(now), [], "no draft is the ordinary case and writes no row");
  mkdirSync(path);
  rows.length = 0;
  assert.equal(readRetroDraft(path, now, log), undefined);
  assert.equal(rows[0]?.reason, "unreadable");
});

test("W1-T18445: a draft that cannot be saved is reported and does not stop the retro", (t) => {
  const { dir, rows, log, draft } = fixture(t);
  writeFileSync(join(dir, "state"), "a file where the folder should be");
  saveRetroDraft(join(dir, "state", "retro-draft.json"), draft, log);
  assert.deepEqual(rows.map((row) => row.step), ["retro.draft_unsaved"]);
  dropRetroDraft(join(dir, "state", "retro-draft.json"), "publishing", log);
  assert.equal(rows.length, 1, "nothing was kept, so nothing is dropped");
});

test("W1-T18445: a kept draft lands on a newer main under the new run's id, with its author and subject", (t) => {
  const { repo, path, commit, cut, rows, log, draft } = fixture(t);
  commit(repo, PLAN.replace("line 2\n", "line 2\nmerged meanwhile\n"), "docs: main moved elsewhere");
  saveRetroDraft(path, draft, log);
  const worktreePath = cut("second");
  assert.equal(applyRetroDraft(draft, { path, worktreePath, runId: NEW_RUN }, log), true);
  assert.equal(readFileSync(join(worktreePath, "MASTER-PLAN.md"), "utf8"),
    PLAN.replace("line 2\n", "line 2\nmerged meanwhile\n").replace("line 20\n", `line 20\nlearned by ${NEW_RUN}\n`));
  assert.equal(git(worktreePath, "log", "-1", "--format=%an|%s|%(trailers:key=Remudero-Task,valueonly)"), `fixture|[retro] docs(plan): what the fleet learned|${NEW_RUN}`);
  assert.equal(git(worktreePath, "rev-list", "--count", "main..HEAD"), "1");
  assert.equal(existsSync(path), true, "the draft stays until it is published, so a second restart costs nothing either");
  assert.deepEqual(rows.at(-1), { step: "retro.draft_resumed", draft_run_id: OLD_RUN, draft_saved_at: SAVED, session_id: "s-draft" });
});

test("W1-T18445: a draft that main contradicts, already holds, or that git can't read is dropped and leaves the worktree at main", (t) => {
  const { repo, path, commit, cut, rows, log, draft } = fixture(t);
  const refused = (name: string, kept: RetroDraft) => {
    saveRetroDraft(path, kept, log);
    const worktreePath = cut(name);
    assert.equal(applyRetroDraft(kept, { path, worktreePath, runId: OLD_RUN }, log), false);
    assert.equal(git(worktreePath, "rev-parse", "HEAD"), git(repo, "rev-parse", "main"));
    assert.equal(git(worktreePath, "status", "--porcelain"), "");
    assert.doesNotMatch(git(worktreePath, "status"), /am session/, "no half-applied mailbox is left behind");
    assert.equal(existsSync(path), false);
    return rows.at(-1)?.reason;
  };
  assert.equal(refused("garbled", { ...draft, patch: "not a mailbox\n" }), "does-not-apply");
  commit(repo, PLAN.replace("line 20\nline 21\n", "rewritten\n"), "docs: main rewrote the same lines");
  assert.equal(refused("contradicted", draft), "does-not-apply");
  commit(repo, DRAFTED, "docs: main already has it");
  assert.equal(refused("held", draft), "already-on-main");
});
