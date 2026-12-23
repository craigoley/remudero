import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFollowups } from "#src/lib/worker.js";
import { mineFollowups, routeFollowupsToRegistry, type LedgerRecord } from "#src/lib/retro.js";
import type { Proposal } from "#src/lib/inbox.js";

// W1-T17621: W1-T15703 and W1-T17151 stop an ask for one task's record from becoming a task, but 6 of 7 real asks
// harvested between 2026-11-25 and 2026-12-17 still did. Each also says where to look ("in public Git history",
// "using `grep ...`") or gives its reason in a second sentence, and the word allowlists read those as work.

/** Route texts as production does: a worker's report, the report parser, the retro miner, then the router. */
function route(texts: string[]): Map<string, string> {
  const entries = parseFollowups(["## Follow-ups", "", ...texts.map((text) => `research: ${text}`)].join("\n"));
  assert.equal(entries?.length, texts.length, "every follow-up survives the report parser");
  const record: LedgerRecord = { run_id: "W1-T17621-fixture", ts: "2026-12-21T00:00:00Z", task_id: "W1-T15000", step: "report.followups", entries };
  const harvest = mineFollowups([record]);
  assert.equal(harvest.candidates.length, texts.length);
  let state: Proposal[] = [];
  const outcomes = routeFollowupsToRegistry(harvest, {
    registryPath: "/nonexistent/registry.json",
    updateRegistry: (_path: string, update: (current: Proposal[]) => Proposal[] | null) => {
      const next = update(state);
      if (next !== null) state = next;
      return next;
    },
  });
  assert.equal(state.length, outcomes.filter((o) => o.routed).length, "the registry holds exactly the routed asks");
  return new Map(outcomes.map((o) => [o.candidate.text, o.routed ? "routed" : o.arm]));
}

/** Each ask alone, so two asks for one record are never merged as duplicates. */
const armOf = (text: string) => route([text]).get(text);

// Verbatim from the fleet's ledger.
const REAL_LOOKUPS = [
  "Locate W1-T15050’s task record in public Git history, because its acceptance criteria are missing from this checkout.",
  "Locate the authoritative W1-T16279 task record, because its supplied path is absent and implementation requirements remain unverified.",
  "Locate W1-T16432 in the dispatch source and recover its acceptance criteria, since the supplied record is absent from this checkout.",
  "Locate the W1-T15613 record, using `ls plan/tasks.d | grep T15613` and `grep -rn T15613 plan MASTER-PLAN.md`. The path in the prompt doesn't exist, and the acceptance criteria are needed.",
  "locate the W1-T9948 record (ops catalog, or `git show 4cf7bf654d^` for the old `plan/tasks.d` file) — the prompt's path doesn't exist and the acceptance criteria are needed.",
];

test("W1-T17621 criterion 1: a record lookup that names where to look, or why, is answered by the task lookup", () => {
  for (const text of REAL_LOOKUPS) assert.equal(armOf(text), "record-lookup", text);
});

test("W1-T17621 criterion 2: invariant:work-asks-still-route — a lookup ask that also names work, or two ids, still routes", () => {
  const work = [
    "Locate W1-T15050's task record and fix the dispatcher",
    "locate the W1-T9948 record, then add a test for it",
    "Locate the W1-T16415 task record so the implementer can verify the structural fix against the filed acceptance criteria",
    "Locate the W1-T15050 and W1-T15613 task records in public Git history",
    // Work beside each phrase that is set aside.
    "Locate W1-T15050's task record in public Git history and repair the dispatcher",
    "Locate the W1-T15613 record, using `npm run plan:repair`",
    "Locate the W1-T15613 record, using `ls plan && rm plan/old.yaml`",
    "Locate the W1-T15613 record and `npm run plan:repair`",
    "Locate the W1-T9948 record (ops catalog, then repair the prompt)",
    "Locate the W1-T9948 record (ops catalog, or `npm run plan:repair`)",
    "Locate the W1-T9948 record (file it in the ops catalog)",
    "Locate the W1-T9948 record (ops catalog, file it)",
    "Locate the W1-T9948 record. The prompt's path must be corrected.",
    "Locate the W1-T9948 record — the prompt's path doesn't exist, so correct the prompt.",
    "Locate the W1-T9948 record. A plan is needed.",
    "Locate the W1-T9948 record, because a design is needed.",
    "Locate the W1-T9948 record, because its implementation is missing.",
  ];
  for (const text of work) assert.equal(armOf(text), "routed", text);
});

test("W1-T17621 criterion 3: invariant:prior-fixtures-unchanged — asks the earlier suites settle keep their answer", () => {
  const settled: Array<[string, string]> = [
    ["Locate the W1-T14882 record in the ops catalog to recover its design and acceptance criteria.", "record-lookup"],
    ["Locate W1-T14882 in the ops catalog", "record-lookup"],
    ["Locate W1-T13590’s task record, because the supplied path is absent.", "record-lookup"],
    ["Locate W1-T13590’s task record — file it under this plan.", "routed"],
    ["Locate W1-T13590’s task record (test its proof).", "routed"],
    ["Locate the W1-T13459 task record. Test its acceptance proof.", "routed"],
    ["Locate the W1-T16076 task record, because its supplied path is absent and its criteria are needed before measuring the population.", "routed"],
  ];
  for (const [text, arm] of settled) assert.equal(armOf(text), arm, text);
});
