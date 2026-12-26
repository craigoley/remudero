// W1-T15925: a failed record write names the staging file it could not remove, not only the record path.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { writeRecordOnlyReview } from "#src/cli/commands/review.js";
import { fixedClock } from "#src/lib/clock.js";
import { writeAtomic, type WriteAtomicIo } from "#src/lib/fs-race-safe.js";
import { SHADOW_NO_PUBLICATION, type ShadowReviewResult } from "#src/lib/review-record.js";
import { makeTempDir } from "#src/lib/tmp.js";

const HEAD = "c".repeat(40);
const CODE = "d".repeat(40);
const PR = "https://github.com/craigoley/remudero/pull/7";

/** An io whose stage is written, whose rename fails with `renameError`, and whose removal fails (or succeeds). */
function failingIo(renameError: Error, rmFails: boolean): WriteAtomicIo & { removed: string[]; staged: string[] } {
  const removed: string[] = [];
  const staged: string[] = [];
  return {
    removed, staged,
    mkdirSync: () => {},
    writeFileSync: (path) => { staged.push(path); },
    renameSync: () => { throw renameError; },
    rmSync: (path) => {
      if (rmFails) throw new Error("EBUSY: stage held open");
      removed.push(path);
    },
  };
}

test("W1-T15925 criterion 1: a failed atomic write names the stage it could not remove and rethrows its own error", () => {
  const dir = makeTempDir("t15925-atomic");
  const own = Object.assign(new Error("EXDEV: rename refused"), { code: "EXDEV" });
  const io = failingIo(own, true);
  let thrown: unknown;
  try { writeAtomic(join(dir, "rec.json"), "{}", { io }); } catch (e) { thrown = e; }
  assert.equal(thrown, own, "the very error object the write failed with is rethrown");
  assert.equal((thrown as Error).message, "EXDEV: rename refused");
  assert.equal((thrown as { code?: string }).code, "EXDEV");
  assert.equal((thrown as { stage?: string }).stage, io.staged[0], "the staging path is attached as stage");
  assert.match(String((thrown as { stageError?: string }).stageError), /EBUSY: stage held open/);

  // A stage that WAS removed is never named.
  const clean = Object.assign(new Error("EXDEV again"), { code: "EXDEV" });
  const cleanIo = failingIo(clean, false);
  let cleanThrown: unknown;
  try { writeAtomic(join(dir, "rec.json"), "{}", { io: cleanIo }); } catch (e) { cleanThrown = e; }
  assert.equal(cleanThrown, clean);
  assert.equal("stage" in (cleanThrown as object), false);
  assert.equal("stageError" in (cleanThrown as object), false);
  assert.deepEqual(cleanIo.removed, cleanIo.staged);
});

test("W1-T15925 criterion 2: a record-only write whose stage cannot be removed names it on its review.recorded row", async () => {
  const dir = makeTempDir("t15925-record");
  const path = join(dir, "records", "pr-7.json");
  const io = failingIo(Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" }), true);
  const rows: Record<string, unknown>[] = [];
  const causes: string[] = [];
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.join(" ")); };
  let code: number;
  try {
    code = await writeRecordOnlyReview({
      path, prUrl: PR, owner: "craigoley", repo: "remudero", prNumber: 7, taskId: "W1-T1",
      inputDigest: `v2:${"1".repeat(64)}`, hashedHeadSha: HEAD, loadedCodeSha: () => CODE, rereadHeadSha: () => HEAD,
      result: {
        state: "success", headSha: HEAD, reviewerOutcome: "success",
        criteria: [{ claim: "c", proof: "grep: x", met: true, reason: "", proof_exec: "executed_pass" }],
        testTheater: false, summary: "s", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
        verdictWithheld: SHADOW_NO_PUBLICATION, reviewDecisionDigest: `v2:${"2".repeat(64)}`,
        evaluatorProvenance: { provider: "claude", requestedModel: "m", servedModel: "m", effort: null, sessionId: "s" },
      } as unknown as ShadowReviewResult,
      freshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }) as never,
      log: (step, extra = {}) => { rows.push({ step, ...extra }); },
      exit: { as: (cause) => { causes.push(cause); } },
      clock: fixedClock(Date.parse("2026-11-30T18:30:00Z")),
      write: (p, record) => { writeAtomic(p, JSON.stringify(record), { io, mode: 0o600, tmpTag: "record" }); },
    });
  } finally { console.error = realError; }
  assert.equal(code, 1);
  assert.deepEqual(causes, ["record-unwritten"]);
  const row = rows.find((r) => r.written === false);
  assert.ok(row, JSON.stringify(rows));
  assert.equal(row.leftover_stage, io.staged[0]);
  assert.match(String(row.leftover_stage_error), /EBUSY: stage held open/);
  assert.match(String(row.error), /ENOSPC/);
  assert.ok(errors.some((e) => e.includes(io.staged[0]!) && e.includes(path)), errors.join("\n"));
});
