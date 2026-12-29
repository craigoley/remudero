/**
 * A FULL PASS RECORDS THE MERGE OF A TASK THAT ONLY THE OPS CATALOG HOLDS.
 *
 * Core's log, 2026-12-28 13:00Z to 2026-12-29 13:45Z: 63 full passes ended, 329 pull requests merged, and `verdict.merged`
 * was written in one pass only (90 rows). That pass read 8,308 merged tasks. The other 62 read 4,953, the public plan's:
 * a pass that takes no published read makes its own, and asked for it with the public plan alone. The incident rule
 * no-merges-with-green-queue counts those rows, so it reported merges=0 while the fleet merged.
 *
 * FIXTURES ONLY: the read is a function that answers in-process, GitHub is a fake, and the log is a temp file.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fullPassTickRead } from "#src/cli/commands/daemon.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { ReadGeneration } from "#src/lib/read-plane.js";
import type { GitHub } from "#src/lib/status.js";
import { runCreditBackfill } from "#src/lib/sweep.js";
import { buildCreditCandidates, type TickReadFacts, type TickReadInput } from "#src/lib/tick-read-worker.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { servedTickRead } from "#test/helpers/run-task-test.js";

const task = (id: string): Task =>
  ({ id, title: id, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "medium", status: "queued", attempts: 0, files: ["src/example.ts"] });
const planOf = (...ids: string[]): Plan => {
  const tasks = ids.map(task);
  return { tasks, byId: new Map(tasks.map((entry) => [entry.id, entry])) };
};

/** Every task in `merged` has one merged pull request that names it. */
function mergedPulls(merged: Record<string, number>): Partial<GitHub> {
  const pulls = Object.entries(merged).map(([id, number]) => ({ id, number, url: `https://github.com/acme/remudero/pull/${number}`,
    state: "MERGED" as const, headRefName: `run-${id}-1000`, body: `Remudero-Task: ${id}\n` }));
  const byRef = (ref: string | number) => pulls.find((pull) => pull.number === Number(String(ref).split("/").pop()));
  return {
    listMergedHeadBranches: () => pulls,
    mergedTrailerLookup: () => (id: string) => pulls.find((pull) => pull.id === id) ?? null,
    prByRef: (ref) => byRef(ref) ?? null,
    headRefName: (url) => byRef(url)?.headRefName,
    prBody: (url) => byRef(url)?.body,
    changedFiles: () => ["src/example.ts"],
  };
}

/** One full pass with no published read: it makes its own read, then runs the credit step on what that read found. */
async function fullPass(publicPlan: Plan, ops: { outcome: "ok" | "unavailable"; plan?: Plan } | undefined, merged: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-full-pass-credit-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const asked: TickReadInput[] = [];
  try {
    const read = async (input: TickReadInput): Promise<ReadGeneration<TickReadFacts>> => {
      asked.push(input);
      const facts = { plan: input.plan, creditCandidates: buildCreditCandidates("acme", "remudero", input.plan, ledgerPath, undefined,
        fakeGitHub(mergedPulls(merged)), () => undefined) };
      return { generation: 1, source: "inline", readStartedAtMs: 0, facts: facts as unknown as TickReadFacts };
    };
    const serve = fullPassTickRead({ published: () => undefined, read, publicPlan: () => publicPlan, ops: () => ops as never,
      previous: () => undefined, stamp: servedTickRead, log: () => {} });
    const facts = (await serve()) as TickReadFacts;
    assert.equal(serve.lastServe()?.source, "own_read", "control: the pass made its own read");
    await runCreditBackfill(facts.creditCandidates, { ledgerPath, runId: "full-pass" });
    const rows = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    return { asked, credited: rows.filter((row) => row.step === "verdict.merged").map((row) => row.task_id).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a full pass's own read records the merge of a task that only the ops catalog holds", async () => {
  const pass = await fullPass(planOf("W1-T1"), { outcome: "ok", plan: planOf("W1-T2", "W1-T3") }, { "W1-T1": 11, "W1-T2": 12 });
  assert.deepEqual(pass.credited, ["W1-T1", "W1-T2"], "the merged ops task is recorded, and the open one is not");
  assert.deepEqual(pass.asked.map((input) => input.plan.tasks.map((entry) => entry.id)), [["W1-T1", "W1-T2", "W1-T3"]]);
});

test("a full pass still records public merges when the ops catalog can't be read or none is configured", async () => {
  for (const ops of [undefined, { outcome: "unavailable" as const }]) {
    const pass = await fullPass(planOf("W1-T1"), ops, { "W1-T1": 11, "W1-T2": 12 });
    assert.deepEqual(pass.credited, ["W1-T1"]);
  }
});
