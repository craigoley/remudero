import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Receipt = [
  ts: string,
  run_id: string,
  proposal_id: number,
  draft_input_key: number,
  ...event: [step: "inbox.draft_synthesized", num_turns: number] | [step: "inbox.drafted", lint_clean: boolean],
];

export function measureCleanDraftTurns() {
  const record = readFileSync(join(REPO_ROOT, "docs/forensics/inbox-draft-turns.md"), "utf8");
  const extract = /^```json\n(\[\n[\s\S]*?\n\])\n```$/m.exec(record);
  assert.ok(extract, "the forensic record must include the ledger receipt extract");
  const receipts: Receipt[] = JSON.parse(extract[1]!);
  const lastSynthesis = new Map<string, number>();
  const histogram = new Map<number, number>();
  let previousTs = "";
  for (const [ts, runId, proposalId, inputKey, step, value] of receipts) {
    assert.ok(ts >= previousTs, "receipts must be in timestamp order");
    previousTs = ts;
    assert.ok(runId && Number.isSafeInteger(proposalId) && Number.isSafeInteger(inputKey), "incomplete draft receipt identity");
    const key = JSON.stringify([runId, proposalId, inputKey]);

    if (step === "inbox.draft_synthesized") {
      assert.ok(Number.isSafeInteger(value) && value >= 0, `invalid synthesis turn count for ${key}`);
      lastSynthesis.set(key, value);
    } else {
      assert.ok(step === "inbox.drafted" && typeof value === "boolean", `invalid draft receipt for ${key}`);
      if (!value) continue;
      const turns = lastSynthesis.get(key);
      assert.ok(turns !== undefined, `clean draft has no preceding synthesis for ${key}`);
      histogram.set(turns, (histogram.get(turns) ?? 0) + 1);
    }
  }

  assert.ok(histogram.size > 0, "the extract must contain clean draft receipts");
  const countsByTurns = Array.from({ length: Math.max(...histogram.keys()) + 1 }, (_, turns) => histogram.get(turns) ?? 0);
  const population = countsByTurns.reduce((sum, count) => sum + count, 0);
  const rank = Math.ceil(population * 0.99);
  let cumulative = 0;
  const p99 = countsByTurns.findIndex((count) => {
    cumulative += count;
    return cumulative >= rank;
  });
  return { countsByTurns, population, rank, p99 };
}

test("W1-T20594 criterion 1: derives the clean-draft population and p99 from ledger-backed receipts", () => {
  const { p99 } = measureCleanDraftTurns();
  const { maxTurns } = loadMounts(mountsPath(REPO_ROOT)).synthesis.inbox_draft;
  assert.equal(maxTurns, p99 + Math.ceil(p99 * 0.25));
  assert.ok(maxTurns < 400);
});
