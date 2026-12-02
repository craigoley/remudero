// OBSERVED 2026-12-02 00:17Z on the fleet host: a 4,663 ms daemon loop stall whose top frame was an anonymous function
// in isRatifiedInLedger (517 ms self). The draft pass asked it once per proposal, and each ask walked the whole live
// ledger. The pass now builds ledgerProposalVerdicts' index once and answers every proposal from it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Config } from "#src/lib/config.js";
import type { Proposal } from "#src/lib/inbox.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { buildInboxDraftHook } from "#src/run-task.js";

const TITLE = "the draft pass answers isRatified for every proposal from one ledger index, and a ratified proposal is still not drafted";

test(TITLE, async () => {
  const measuring = process.env.RMD_RATIFY_INDEX_PROBE === "1";
  if (!measuring) {
    // Precise profiling resets V8's coverage counters, so the count runs in a child isolated from the parent's coverage.
    const probe = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--import", "tsx", fileURLToPath(import.meta.url)], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "", RMD_RATIFY_INDEX_PROBE: "1" },
    });
    assert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
    assert.match(probe.stdout, /^# tests 1$/m);
    assert.match(probe.stdout, /^# fail 0$/m);
  }
  const root = makeTempDir("ratify-index");
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const ids = Array.from({ length: 12 }, (_, i) => `P-${i}`);
  const proposals: Proposal[] = ids.map((id) => ({ id, summary: id, evidenceAnchors: [] }));
  writeFileSync(join(state, "inbox-proposals.json"), JSON.stringify({ proposals }));
  writeFileSync(join(state, "ledger.ndjson"), [
    ...Array.from({ length: 500 }, (_, i) => ({ step: "worker.activity", task_id: `other-${i}` })),
    { step: "ratify.approved", task_id: "P-3" },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const session = new Session();
  if (measuring) {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  }
  /** Call counts since the last snapshot; each snapshot resets V8's counters, so one snapshot answers every name. */
  const counts = async (): Promise<(name: string) => number> => {
    const { result } = await session.post("Profiler.takePreciseCoverage");
    const fns = result.filter((script) => script.url.endsWith("/src/lib/inbox.ts")).flatMap((script) => script.functions);
    return (name) => fns.filter((fn) => fn.functionName === name).reduce((sum, fn) => sum + (fn.ranges[0]?.count ?? 0), 0);
  };
  try {
    if (measuring) await counts();
    const batches: string[][] = [];
    const hook = buildInboxDraftHook("o", "r", { root } as Config, "RUN-RATIFY", () => {},
      async (due) => {
        batches.push(due.map((proposal) => proposal.id));
        return due.map((proposal) => ({ proposalId: proposal.id, ok: false as const, error: "ordinary failure" }));
      },
      () => true, () => "sha", async () => true);
    writeFileSync(join(state, "inbox-draft-attempts.json"), "{}");
    await hook();
    assert.ok(batches.flat().length > 0, "positive control: the pass drafts proposals");
    assert.ok(!batches.flat().includes("P-3"), "the ratified proposal is not drafted");
    if (measuring) {
      const called = await counts();
      assert.equal(called("isRatifiedInLedger"), 0, "no per-proposal walk of the live ledger");
      assert.ok(called("ledgerProposalVerdicts") >= 1, "positive control: the counter sees the index being built");
    }
  } finally {
    if (measuring) {
      await session.post("Profiler.stopPreciseCoverage");
      session.disconnect();
    }
    rmSync(root, { recursive: true, force: true });
  }
});
