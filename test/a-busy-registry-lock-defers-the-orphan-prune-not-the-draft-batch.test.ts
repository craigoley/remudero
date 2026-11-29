/**
 * 2026-11-28: the draft rung's orphan prune met a busy proposal registry lock at 16:17:35Z and threw
 * "proposal registry deadline: timed out after 2000ms" to the rung's outer catch, so the whole pass drafted
 * nothing. The prune is housekeeping: a busy lock now leaves it to the next pass, and the batch still runs.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "../src/lib/config.js";
import type { DraftedCandidate } from "../src/lib/inbox.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import { buildInboxDraftHook } from "../src/run-task.js";

const cand = (id: string): DraftedCandidate => ({ proposalId: id, fragmentYaml: `- id: ${id}\n`, stampLine: "stamp", anchorFingerprint: "" });

test("a busy registry lock defers the orphan prune and the draft batch still runs", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}prune-busy-`));
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const registryPath = join(state, "inbox-proposals.json");
  const draftsPath = join(state, "inbox-drafts.json");
  writeFileSync(registryPath, JSON.stringify({ proposals: [{ id: "LIVE", summary: "needs a draft", evidenceAnchors: [] }] }));
  writeFileSync(draftsPath, JSON.stringify({ GONE: cand("GONE") }, null, 2));
  // A live holder: this very process, started before the lock was taken, so the lock is never reclaimed as stale.
  const lockPath = `${registryPath}.lock`;
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }));
  try {
    const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const batches: string[][] = [];
    const hook = buildInboxDraftHook("o", "r", { root } as Config, "RUN-1", (step, extra = {}) => void logs.push({ step, extra }),
      async (due) => { batches.push(due.map((p) => p.id)); return []; });
    await hook();
    assert.equal(logs.find((l) => l.step === "inbox.draft_rung.error"), undefined, "a busy prune lock does not end the rung");
    const deferred = logs.find((l) => l.step === "inbox.drafts_prune_deferred");
    assert.equal(deferred?.extra.outcome, "deadline", "the deferral is ledgered with the lock's outcome");
    assert.deepEqual(batches, [["LIVE"]], "the due proposal is still drafted on the same pass");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(draftsPath, "utf8"))), ["GONE"], "the orphan waits for the next pass");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
