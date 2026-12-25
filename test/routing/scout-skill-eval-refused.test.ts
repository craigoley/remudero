import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { UNIT_TEST_DISCRIMINATES_NOTE } from "#src/lib/golden-corpus.js";
import type { ReplayIdleSignal } from "#src/lib/golden-corpus.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import type { Task } from "#src/lib/plan.js";
import { readCorpusRows, skillEvalCommand, type SkillEvalCommandInput } from "#src/lib/skill-eval-command.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// OBSERVED on core 2026-12-09..25: `skill_eval.refused` rows with reason `ledger-unreadable` naming archives that
// compaction had merged into a newer file while the eval's minutes-long ledger read was running. The ledger was whole.

const PROPOSAL_ID = "skill-draft:proc-eval";
const DRAFT_NAME = "types-first";
const STAMP_MS = Date.parse("2026-10-01T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60_000;
const NOW_MS = Date.parse("2026-10-13T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const MERGES: Array<[string, number]> = [["W1-T9100", STAMP_MS - DAY_MS], ["W1-T9101", STAMP_MS + 1], ["W1-T9102", STAMP_MS + DAY_MS],
  ["W1-T9103", STAMP_MS + 2 * DAY_MS]];
const IDLE: ReplayIdleSignal = { liveness: { state: "up", quiet: true },
  headroom: { billingMode: "subscription", session: { percentUsed: 20 }, weekly: [{ label: "all models", percentUsed: 40 }] } };
const STACK = {
  pin: { provider: "claude", model: "model-under-test", effort: "high", billing: "subscription" as const, stackHash: "stack-1" },
  revisions: { harnessRevision: "h1", promptRevision: "p1", toolRevision: "t1", scorerRevision: "s1", environmentRevision: "e1" },
  stackEvidence: {},
};
const MARKDOWN = `---\nname: ${DRAFT_NAME}\ndescription: run the type checker first\napplies-to: implement\n---\n\n## Procedure\n\n- Run the type checker.\n`;
const MERGED_NAME = "ledger.2026-12-31T00-00-00-000Z.ndjson.gz";

/** A merged task as the ledger records it: a discriminating `review.posted` a minute before its merge credit. */
const mergedRows = (taskId: string, ms: number): Record<string, unknown>[] => [
  { ts: iso(ms - 60_000), step: "review.posted", task_id: taskId, run_id: `R-${taskId}`, merge_base_sha: `base-${taskId}`, head_sha: `head-${taskId}`,
    decision_verdict: { criteria: [{ claim: `claim of ${taskId}`, proof: `unit test: held-out title of ${taskId}`, proof_exec: "executed_pass",
      reason: `passed; ${UNIT_TEST_DISCRIMINATES_NOTE}` }] } },
  { ts: iso(ms), step: "verdict.merged", task_id: taskId, run_id: `R-${taskId}` },
];

/** A state dir holding one gzip archive per merged task, a live ledger, the registry and the approved skill tree. */
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}skill-eval-refused-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  writeLedger([], { dir: stateDir, rotations: MERGES.map(([taskId, ms], index) => ({ at: `2026-12-2${index}T00:00:00.000Z`, gz: true,
    rows: mergedRows(taskId, ms) })) });
  const archives = readdirSync(stateDir).filter((name) => name.endsWith(".ndjson.gz")).sort();
  const registryPath = join(stateDir, "inbox-proposals.json");
  writeFileSync(registryPath, JSON.stringify({ proposals: [{ id: PROPOSAL_ID, summary: "a staged draft", evidenceAnchors: [],
    skillFile: { name: DRAFT_NAME, markdown: MARKDOWN }, skillFileStagedAt: iso(STAMP_MS) }] }));
  const approvedDir = join(root, "approved-skills");
  mkdirSync(join(approvedDir, "review-the-diff"), { recursive: true });
  writeFileSync(join(approvedDir, "review-the-diff", "SKILL.md"),
    "---\nname: review-the-diff\ndescription: d\napplies-to: implement\n---\n\nLook at the whole diff before you push.\n");
  const tasks = MERGES.map(([id]) => ({ id, title: id, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "medium",
    status: "queued", attempts: 0, files: [`src/lib/${id}.ts`] }) as Task);
  const rows: LedgerLine[] = [];
  const dispatched: string[] = [];
  const deps: SkillEvalCommandInput = {
    registryPath: () => registryPath,
    stateDir: () => stateDir,
    approvedSkillsDir: () => approvedDir,
    loadPlanTasks: () => tasks,
    dispatcherFor: () => async (request) => {
      const n = dispatched.push(request.arm) - 1;
      return { headDir: `/heads/${n}`, headSha: `sha-${n}`, servedModel: "model-under-test", billingMode: "subscription", costUsd: 1.25,
        cleanup: () => {} };
    },
    stack: () => STACK,
    readIdle: async () => IDLE,
    log: (row) => { rows.push(row); },
    grade: ({ headDir }) => {
      const verdict = dispatched[Number(headDir.split("/").pop())] === "with-skill" ? "pass" : "fail";
      return { verdict, passed: verdict === "pass" ? 1 : 0, failed: verdict === "fail" ? 1 : 0, unmeasurable: 0, holdouts: 0, reasons: [] };
    },
    clock: fixedClock(NOW_MS),
    print: () => {},
  };
  /** What compaction leaves: one archive with every row of `names`, and the originals moved to its store. */
  const compact = (names: readonly string[]): void => {
    writeFileSync(join(stateDir, MERGED_NAME), gzipSync(names.map((name) => gunzipSync(readFileSync(join(stateDir, name))).toString()).join("")));
    mkdirSync(join(stateDir, "ledger-superseded"), { recursive: true });
    for (const name of names) renameSync(join(stateDir, name), join(stateDir, "ledger-superseded", name));
  };
  return { stateDir, archives, deps, rows, dispatched, compact };
}

const refusals = (rows: readonly LedgerLine[]): LedgerLine[] => rows.filter((row) => row.step === "skill_eval.refused");

/** The production reader, with `after` run once when the first row has been read and the later archives are only listed. */
function readerMovingArchives(after: () => void): NonNullable<SkillEvalCommandInput["readLedger"]> {
  let pending = true;
  return (stateDir, onUnread, signal) => readCorpusRows(stateDir, onUnread, signal, { where: () => { if (pending) { pending = false; after(); } return true; } });
}

test("W1-T18297: skill_eval.refused no longer recurs", async (t) => {
  const fx = fixture(t);
  fx.deps.readLedger = readerMovingArchives(() => fx.compact(fx.archives.slice(1)));
  const code = await skillEvalCommand([PROPOSAL_ID, "--confirm-spend"], fx.deps);
  assert.ok(readdirSync(fx.stateDir).includes(MERGED_NAME), "fixture: compaction merged three archives during the read");
  assert.deepEqual(refusals(fx.rows), [], "an archive merged away during the read is read from the merged file, not refused");
  assert.equal(code, 0, "the eval ran on the tasks the merged archive holds and passed");
  assert.equal(fx.dispatched.length > 0, true, "attempts were dispatched");
});

test("W1-T18297: the symptom is still recorded when its failure occurs", async (t) => {
  const fx = fixture(t);
  const broken = join(fx.stateDir, fx.archives[1]!);
  writeFileSync(broken, "not a gzip file");
  // An archive that is still listed and cannot be read is a failure; one merged away beside it does not hide it.
  fx.deps.readLedger = readerMovingArchives(() => fx.compact(fx.archives.slice(2)));
  const code = await skillEvalCommand([PROPOSAL_ID, "--confirm-spend"], fx.deps);
  const [row, ...rest] = refusals(fx.rows);
  assert.deepEqual(rest, []);
  assert.equal(row!.reason, "ledger-unreadable");
  assert.equal(row!.task_id, PROPOSAL_ID);
  assert.match(String(row!.detail), new RegExp(fx.archives[1]!.replace(/\./g, "\\.")));
  assert.equal(code, 2);
  assert.deepEqual(fx.dispatched, [], "nothing was dispatched");

  // The same refusal through the default reader, with nothing moving.
  const plain = fixture(t);
  writeFileSync(join(plain.stateDir, plain.archives[1]!), "not a gzip file");
  assert.equal(await skillEvalCommand([PROPOSAL_ID, "--confirm-spend"], plain.deps), 2);
  assert.deepEqual(refusals(plain.rows).map((r) => r.reason), ["ledger-unreadable"]);
});

test("W1-T18297: an abort during the ledger read is a cancellation, and any other read failure is not", async (t) => {
  const fx = fixture(t);
  const controller = new AbortController();
  fx.deps.control = { signal: controller.signal };
  fx.deps.readLedger = async function* () { controller.abort(new Error("container recycle")); throw controller.signal.reason; };
  assert.equal(await skillEvalCommand([PROPOSAL_ID, "--confirm-spend"], fx.deps), 2);
  assert.deepEqual(fx.rows.map((row) => [row.step, row.detail]), [["skill_eval.cancelled", "Error: container recycle"]]);
  assert.deepEqual(fx.dispatched, []);

  const failing = fixture(t);
  failing.deps.readLedger = async function* () { throw new Error("disk gone"); };
  await assert.rejects(skillEvalCommand([PROPOSAL_ID, "--confirm-spend"], failing.deps), /disk gone/);
  assert.deepEqual(failing.rows, [], "a read failure that is no cancellation writes no cancellation row");
});
