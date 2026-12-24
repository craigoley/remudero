import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { boardSnapshotPath, createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { mapBoardPr } from "#src/lib/open-prs-rest.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { checkReaderAgreement, independentQueueGateway } from "#src/lib/reader-agreement.js";
import { buildBatchedGithub, type GitHub } from "#src/lib/status.js";
import { ghShim, type GhShim } from "#test/helpers/gh-shim.js";

/**
 * W1-T18482 — A BOARD REFRESH SENDS BACK ONLY THE CLOSED PRS IT READ, AND THE AGREEMENT CHECK KEEPS ONE COPY OF ITS OWN.
 * The refresh handed a worker every closed PR with its description and took them all back, so each board held a second
 * copy; the check's board also kept the snapshot cache's rows and line buffers, and rewrote the board's file.
 */

const OWNER = "o";
const savedHome = process.env.HOME;
const savedPath = process.env.PATH;
afterEach(() => {
  process.env.HOME = savedHome;
  process.env.PATH = savedPath;
});

const stamp = (minute: number): string => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();
const closedPr = (repo: string, number: number, minute = number) => ({
  number, html_url: `https://github.com/${OWNER}/${repo}/pull/${number}`, state: "closed", merged_at: stamp(minute),
  title: `pr ${number} at ${minute}`, body: `the description of ${number}\nRemudero-Task: W1-T${number}`,
  head: { ref: `run-W1-T${number}-1`, sha: String(number).padStart(40, "0") }, updated_at: stamp(minute), created_at: stamp(0),
  user: { login: "rmd-bot", type: "Bot" },
});
type Closed = ReturnType<typeof closedPr>;

/** GitHub's closed list, newest first; everything else is empty. */
function closedListShim(rows: Closed[]): GhShim {
  const sorted = [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const shim = ghShim([{ when: "state=closed", stdout: JSON.stringify(sorted) }, { when: "", stdout: "[]" }]);
  process.env.PATH = `${shim.dir}:${savedPath ?? ""}`;
  return shim;
}

/** A disposable instance whose board has already read `rows`. */
function instance(repo: string, rows: Closed[]): { state: string; snapshot: string } {
  const home = mkdtempSync(join(tmpdir(), "rmd-t18482-"));
  const root = join(home, "Remudero");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root }));
  process.env.HOME = home;
  assert.equal(createBoardSnapshotCache(root, OWNER, repo).commitClosed(rows.map(mapBoardPr)), true);
  return { state: join(root, "state"), snapshot: boardSnapshotPath(root, OWNER, repo) };
}

async function refreshed(gateway: GitHub): Promise<void> {
  const before = gateway.warmTelemetry?.().last?.seq ?? 0;
  gateway.warm?.();
  for (let i = 0; i < 1_500 && (gateway.warmTelemetry?.().last?.seq ?? 0) === before; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(gateway.readFailed?.(), false, String(gateway.readFailureReason?.()));
}

const merged = (gateway: GitHub): Array<[number, string]> => (gateway.listMergedHeadBranches?.() ?? [])
  .map((pr): [number, string] => [pr.number, pr.title ?? ""]).sort((a, b) => a[0] - b[0]);

test("W1-T18482: a refresh hands its worker no description, and the held rows complete a reply of only the changed ones", async () => {
  const repo = "delta";
  const held = [1, 2, 3].map((number) => closedPr(repo, number));
  instance(repo, held);
  // The worker answers with what it was given, so the reply itself shows what crossed to it.
  const reply = { ok: true, truncated: false, bytes: 0, calls: 1, mode: "delta" };
  const workerUrl = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort, workerData } from "node:worker_threads";
    import { inspect } from "node:util";
    const changed = ${JSON.stringify([mapBoardPr(closedPr(repo, 2, 50)), mapBoardPr(closedPr(repo, 4, 60))])};
    changed[1].title = inspect(workerData, { depth: null, maxArrayLength: null });
    const reply = ${JSON.stringify(reply)};
    parentPort.postMessage({ open: { ...reply, mode: "full", rows: [] }, merged: { ...reply, rows: changed }, issues: { ...reply, rows: [] } });
  `)}`);
  const gateway = buildBatchedGithub(OWNER, repo, { offLoop: true, workerUrl, commitTrailerIndex: () => null });
  await refreshed(gateway);
  const rows = merged(gateway);
  assert.deepEqual(rows.slice(0, 3), [[1, "pr 1 at 1"], [2, "pr 2 at 50"], [3, "pr 3 at 3"]], "held rows stay, a changed one is replaced");
  assert.equal(rows.length, 4, "a new one is added");
  const given = rows[3]![1];
  assert.ok(given.includes(stamp(3)), `the worker got each held row's stamp: ${given}`);
  assert.ok(!given.includes("the description of"), "and none of the descriptions");
});

test("W1-T18482: the real refresh worker reads the changed closed PRs and the board shows all of them", async () => {
  const repo = "real";
  const held = [1, 2, 3].map((number) => closedPr(repo, number));
  instance(repo, held);
  closedListShim([held[0]!, closedPr(repo, 2, 50), held[2]!, closedPr(repo, 4, 60)]);
  const gateway = buildBatchedGithub(OWNER, repo, { offLoop: true, commitTrailerIndex: () => null });
  await refreshed(gateway);
  assert.deepEqual(merged(gateway), [[1, "pr 1 at 1"], [2, "pr 2 at 50"], [3, "pr 3 at 3"], [4, "pr 4 at 60"]]);
  assert.equal(gateway.findMergedByTrailer("W1-T3")?.number, 3, "a held row still credits its task");
});

test("W1-T18482: the agreement check reads GitHub for itself, catches a wrong board, and never writes the board's file", async () => {
  const repo = "agree";
  const { state, snapshot } = instance(repo, [closedPr(repo, 1)]);
  const before = readFileSync(snapshot, "utf8");
  // The board has not seen that W1-T2 merged, so it still counts it as queued.
  closedListShim([closedPr(repo, 1), closedPr(repo, 2)]);
  const plan = loadPlanFromYaml([1, 2, 3].map((n) => `- id: W1-T${n}\n  title: "task ${n}"\n  repo: ${repo}\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n`).join(""), "fixture");
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, `${JSON.stringify({ task_id: "W1-T1", run_id: "r", step: "run.start", ts: "2026-10-07T10:00:00.000Z" })}\n`);
  const boardSays = (queued: number) => {
    writeFileSync(join(state, "status.json"), JSON.stringify({ tasks: {} }));
    return checkReaderAgreement({ ledgerPath, runId: "SWEEP-t18482", owner: OWNER, repo, plan, appendLine: () => {},
      boardReader: () => ({ dispatchStreaks: {}, queuedTaskCount: queued, healthyDeploys: {} }) });
  };
  await refreshed(independentQueueGateway(OWNER, repo));
  const wrong = (await boardSays(2)).filter((finding) => finding.figure === "queued_task_count");
  assert.deepEqual(wrong.map((finding) => [finding.board_value, finding.independent_value]), [[2, 1]], "the stale board count is caught");
  assert.deepEqual((await boardSays(1)).filter((finding) => finding.figure === "queued_task_count"), [], "the right count agrees");
  assert.equal(readFileSync(snapshot, "utf8"), before, "the check left the board's snapshot as the board wrote it");
});
