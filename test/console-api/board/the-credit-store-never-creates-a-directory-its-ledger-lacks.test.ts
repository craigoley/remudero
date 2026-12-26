import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Task } from "#src/lib/plan.js";
import {
  deriveStatus,
  loadCreditStore,
  saveCreditStore,
  type CreditStore,
  type CreditStoreFsDeps,
  type DeriveDeps,
} from "#src/lib/status.js";

const taskId = "W1-T14019";
const prUrl = "https://github.com/craigoley/remudero/pull/15001";
const credit: CreditStore = {
  [taskId]: { trailer: { source: "trailer", prUrl, prNumber: 15001, prState: "MERGED" } },
};

test("W1-T14019 criterion 1: the credit store performs no writes beside an absent ledger directory", () => {
  const writes: string[] = [];
  const exists: string[] = [];
  const fs: CreditStoreFsDeps = {
    existsSync: (path) => { exists.push(path); return false; },
    readFileSync: () => { throw new Error("unexpected read"); },
    mkdirSync: (path) => { writes.push(path); },
    writeFileSync: (path) => { writes.push(path); },
    renameSync: (_from, to) => { writes.push(to); },
  };

  saveCreditStore("/absent/merge-credit.json", credit, fs);

  assert.deepEqual(writes, []);
  assert.deepEqual(exists, ["/absent"]);
});

test("W1-T14019 criterion 2: repeated projections leave an absent ledger directory absent", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-credit-projection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const absentDir = join(root, "nonexistent");
  const task: Task = {
    id: taskId, title: "Test credit projection", repo: "remudero", priority: 3,
    type: "implement", depends_on: [], status: "queued", verify: "auto", risk: "low", attempts: 0,
  };
  const deps: DeriveDeps = {
    ledgerPath: join(absentDir, "ledger.ndjson"),
    readLedger: () => [{ step: "correction.provenance", task_id: taskId, actual_pr_url: prUrl }],
    github: {
      prByRef: () => null,
      findMergedByTrailer: () => null,
      headRefName: () => undefined,
      prBody: () => undefined,
      autoMergeArmed: () => false,
      issueByUrl: () => null,
    },
  };

  const first = deriveStatus(task, deps);
  assert.equal(first.merged, true, "the available evidence reaches the normal credit writer");
  assert.deepEqual(deriveStatus(task, deps), first);
  assert.equal(existsSync(absentDir), false);
});

test("W1-T14019 criterion 3: an existing ledger directory supports atomic credit replacement", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-credit-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "merge-credit.json");

  saveCreditStore(path, {});
  saveCreditStore(path, credit);

  assert.deepEqual(loadCreditStore(path), credit);
  assert.deepEqual(readdirSync(root), ["merge-credit.json"]);
});
