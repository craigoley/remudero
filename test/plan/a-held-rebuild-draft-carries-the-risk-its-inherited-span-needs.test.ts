import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { parse, stringify } from "yaml";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { PARKED_PR_REMEDY_STEP, takeParkedPrRemedy, type ParkedPrDecision, type ParkedPrHost,
  type ParkedPrSubject } from "#src/lib/parked-pr-remedy.js";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { shardSlugFromPath, sizingViolation, subsystemsOf } from "#src/lib/task-linter.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// remudero-site main's PORTAL-T78, blob d1e8ac64e41dd30158aa8531658aced91a333636, including #338's added paths.
const PORTAL_TEXT = [
  "- id: PORTAL-T78",
  "  title: \"The canonical docs sync also fetches core's task lifecycle guide, which walks one task from run to merge\"",
  "  repo: remudero-site",
  "  depends_on: []",
  "  priority: 2",
  "  type: implement",
  "  verify: auto",
  "  principles: {tdd: strict}",
  "  budget_usd: 1.50",
  "  risk: low",
  "  origin: architect",
  "  plan_refs: [\"PORTAL-T11\", \"PORTAL-T12\", \"PORTAL-T58\", \"PORTAL-T9\"]",
  "  files:",
  "    - scripts/sync-canonical-docs.mjs",
  "    - \"tests/unit/canonical-doc-sync.test.ts\"",
  "    - \"tests/unit/cli-reference-publication.test.ts\"",
  "  status: queued",
  "  attempts: 0",
  "  rationale: |",
  "    A new user who has installed Remudero next needs to know what happens when they run their first task. Core",
  "    already has a canonical guide for exactly that: docs/task-lifecycle.md (\"This traces what happens to one task",
  "    from plan/tasks.yaml when it is run\"). It covers `rmd run-task <task-id>`, the guard chain, the review gate,",
  "    and the final verdicts (merged, blocked_ci, blocked_review):",
  "    https://github.com/craigoley/remudero/blob/main/docs/task-lifecycle.md",
  "    The site does not publish it. scripts/sync-canonical-docs.mjs fetches eight documents (architecture,",
  "    operator guide, troubleshooting, SECURITY, CONTRIBUTING, LEARNINGS, the OpenAPI file and the CLI reference),",
  "    and task-lifecycle.md is not one of them. Core's docs index (https://github.com/craigoley/remudero/tree/main/docs)",
  "    lists it beside the operator guide and troubleshooting guide that /guides already renders.",
  "    This task adds only the fetch. PORTAL-T79 lists the guide on /guides. Rule 19 splits them because the sync",
  "    script and the page are separate subsystems.",
  "    Settled by lookup: is this already filed or already decided? -> no. No PORTAL task in plan/tasks.yaml or",
  "    plan/tasks.d names task-lifecycle. PORTAL-T11 publishes the guides WS-12 names, and its design says to publish",
  "    only canonical documents and never author a stand-in here; this follows that rule.",
  "    Settled by lookup: does the pinned revision carry the file? -> yes. It is served at",
  "    https://raw.githubusercontent.com/craigoley/remudero/ffbc0bd699f66ecd5398cca674ecc8d1aead5784/docs/task-lifecycle.md,",
  "    the DEFAULT_REVISION in scripts/sync-canonical-docs.mjs. This matters because the sync uses Promise.all: one",
  "    missing file would make every document route render as unavailable.",
  "    Settled by lookup: does this do PORTAL-T9's quickstart? -> no. It adds no install steps, no quickstart route",
  "    and no clean-machine claim. PORTAL-T9 stays human.",
  "    Settled by lookup: is there a canonical \"read the Console\" guide to publish too? -> no. docs/views.md is the",
  "    engineering contract for GET /v1/views/<name>, and docs/control-surface.md is a CLI and daemon reference.",
  "    Neither is a guide for users, so nothing is filed for the Console here (PORTAL-T11: publish nothing rather than",
  "    a local stand-in).",
  "  design: |",
  "    NO-INVARIANTS: additive only; one path is appended to the DOCUMENTS array and the pinned revision, the fetch, the",
  "    manifest shape and the fail-closed cleanup are left unchanged.",
  "    1. Add \"docs/task-lifecycle.md\" to DOCUMENTS in scripts/sync-canonical-docs.mjs. Do not move DEFAULT_REVISION.",
  "  acceptance:",
  "    - claim: \"the canonical docs sync fetches core's task lifecycle guide\"",
  "      proof: \"grep: docs/task-lifecycle.md in scripts/sync-canonical-docs.mjs\"",
  "  falsifier: |",
  "    If scripts/sync-canonical-docs.mjs does not name docs/task-lifecycle.md, the criterion fails. If the pinned",
  "    revision lacks the file, the build log reports \"source unavailable\" and every document route renders as",
  "    unavailable.",
  "",
].join("\n");
const PARENT_PATH = "plan/tasks.d/PORTAL-T78-the-docs-sync-fetches-the-task-lifecycle-guide.yaml";
const HELD_ID = "W1-T900843";
const PR: ParkedPrSubject = { prNumber: 336, prUrl: "https://github.com/craigoley/remudero-site/pull/336",
  headSha: "b714eb07030809c15fd230c5a8867325b8ff2fc2", taskId: "PORTAL-T78", unmetCriteria: [] };
const CLOSE: ParkedPrDecision = { remedy: "close-and-rebuild", inputCriteria: [],
  reason: "the design hold covers red checks and no criterion; the pull request is rebuilt as a held task" };
const TARGET = { owner: "craigoley", repo: "remudero-site", checkoutDir: REPO_ROOT };

async function draft(text = PORTAL_TEXT, decision = CLOSE) {
  const files: TaskFileInput[] = [], rows: Record<string, unknown>[] = [], closed: string[] = [];
  const host: ParkedPrHost = {
    readTaskShard: async () => ({ outcome: "read", target: TARGET, shard: { relPath: PARENT_PATH, text } }),
    reserveTaskId: () => HELD_ID,
    landTaskFiles: async landed => {
      files.push(...landed);
      return { staged: landed.map(f => f.relPath), prUrl: "https://github.com/craigoley/remudero-site/pull/843" };
    },
    closePr: async url => { closed.push(url); },
  };
  const result = await takeParkedPrRemedy(PR, decision, [], host, {
    runId: "t16843", ledgerTaskId: "PORTAL-T78", nowIso: "2026-12-17T15:00:00.000Z",
    cause: "stand-down:design-hold", text: "Which design should the rebuild use?", append: row => { rows.push(row); },
    readLiveHead: () => PR.headSha,
  });
  assert.equal(result.error, undefined, result.reason);
  assert.equal(result.heldTaskId, HELD_ID, result.reason);
  const heldFile = files.find(f => f.newFile === true)!;
  assert.ok(heldFile, "the remedy hands a new held record to its landing");
  const [held] = parseTasksFromYaml(heldFile.content, heldFile.relPath);
  assert.ok(held);
  return { held, heldFile, files, rows, closed };
}

function concerns(task: Task): string[] {
  return [...subsystemsOf(task, undefined, undefined, shardSlugFromPath(task.sourcePath!)?.text.toLowerCase())].sort();
}

function parent(overrides: Record<string, unknown>): string {
  return stringify([{ ...parse(PORTAL_TEXT)[0], ...overrides }], { lineWidth: 0 });
}

test("W1-T16843 criterion 1: the PORTAL-T78 rebuild lands at high span risk and sizing warns at its own path", async () => {
  const w = await draft();
  const original = parse(PORTAL_TEXT)[0];
  assert.equal(original.risk, "low");
  const inheritedSizing = sizingViolation({ ...w.held, risk: original.risk, band_meaning: original.band_meaning });
  assert.equal(inheritedSizing?.severity, "block");
  assert.match(inheritedSizing!.message, /spans 3 distinct subsystems\/concerns/);
  assert.deepEqual(concerns(w.held), ["canonical-doc-sync", "cli-reference-publication", "sync-canonical-docs"]);
  assert.equal(sizingViolation(w.held)?.severity, "warn");
  assert.equal(w.held.risk, "high");
  assert.equal(w.held.band_meaning, "span");
  assert.equal(w.held.sourcePath, w.heldFile.relPath);
  assert.deepEqual(w.closed, [PR.prUrl]);
  assert.deepEqual(w.rows.map(r => [r.step, r.remedy, r.outcome, r.head_sha, r.held_task_id]),
    [[PARKED_PR_REMEDY_STEP, "close-and-rebuild", "taken", PR.headSha, HELD_ID]]);
});

test("W1-T16843 criterion 2: the rebuild preserves inherited obligations and explains its risk raise and concerns", async () => {
  const w = await draft();
  const original = parse(PORTAL_TEXT)[0];
  const landed = parse(w.heldFile.content)[0];
  for (const key of ["files", "acceptance", "depends_on"]) assert.deepEqual(landed[key], original[key], key);
  const line = w.held.rationale!.split("\n").find(line => /risk:low.*risk:high/.test(line));
  assert.ok(line, "one rationale line explains the raise from the parent's risk");
  assert.match(line, /3.*concerns/);
  for (const concern of concerns(w.held)) assert.ok(line.includes(concern), concern);
});

test("W1-T16843 criterion 3: split follow-ups promote low and medium spans while the amended parent keeps its risk", async () => {
  const acceptance = [
    { claim: "The result is reported", proof: "grep: result in src/lib/plan.ts" },
    { claim: "The choice is recorded", proof: "grep: choice in src/lib/task-linter.ts" },
  ];
  for (const [risk, files] of [
    ["low", ["src/lib/plan.ts", "src/lib/task-linter.ts"]],
    ["medium", ["src/lib/plan.ts", "src/lib/task-linter.ts"]],
    ["low", ["src/lib/plan.ts", "test/task-linter.test.ts"]],
  ] as const) {
    const text = parent({ risk, files, acceptance });
    const w = await draft(text, { remedy: "split-follow-up", reason: "one criterion needs a design answer",
      inputCriteria: [{ ...acceptance[1]!, needsInput: true, ladderSpent: true }] });
    assert.equal(w.held.risk, "high");
    assert.equal(w.held.band_meaning, "span");
    assert.equal(sizingViolation(w.held)?.severity, "warn");
    assert.deepEqual(w.held.files, parse(text)[0].files);
    assert.deepEqual(w.held.acceptance, [acceptance[1]]);
    assert.deepEqual(w.held.depends_on, [PR.taskId]);
    const amended = parse(w.files.find(f => f.relPath === PARENT_PATH)!.content)[0];
    assert.equal(amended.risk, risk);
    assert.equal(amended.band_meaning, undefined);
    assert.deepEqual(amended.acceptance, [acceptance[0]]);
    assert.deepEqual(w.closed, []);
  }
});

test("W1-T16843 criterion 4: invariant:in-bound-draft-unchanged, narrow and already-high drafts keep origin/main bytes", async () => {
  const acceptance = [{ claim: "The result is reported", proof: "grep: result in src/lib/pr-blocker.ts" }];
  // Complete landing-payload SHA-256 values measured before the fix at 7e9c4a198331043bce04ef37b4e9bfd4f1927fa7.
  const cases: [Record<string, unknown>, string][] = [
    [{ title: "Pr blocker", risk: "low", files: ["src/lib/pr-blocker.ts", "test/sweep/pr-blocker.test.ts"], acceptance }, "fb2cbb52661f1bb93faacc247770d6fa65b3a81c2b828b546863b01a2a450082"],
    [{ title: "Pr blocker", risk: "medium", files: ["src/lib/pr-blocker.ts"], acceptance }, "05f773aaba7efaa1815a8680edd9b10f6574f6bea07dfcbfa28a74edcb9fe242"],
    [{ risk: "low", files: [], acceptance: [] }, "059babc9689335afdfa09c30579e26e7d07062a0c4e729699b748ebeda7800e8"],
    [{ risk: "high", band_meaning: "blast-radius" }, "9e94959c9a0bc320107cd95b757d9b30b0a4f4b7e8d7978139c88a1036ba7150"],
    [{ risk: "high", band_meaning: "span" }, "233564cd0656143387a9abf69fd18ed3805eee58afce26cb2f0a6205d6c2c52b"],
    [{ risk: "high" }, "7abea004d2f436291d9b352bf368830afcad75103e14e19e95d293e1f5ade912"],
  ];
  for (const [overrides, expected] of cases) {
    const w = await draft(parent(overrides));
    assert.ok(w.held.risk === "high" || concerns(w.held).length < 2);
    const digest = createHash("sha256").update(JSON.stringify(w.files)).digest("hex");
    assert.equal(digest, expected);
  }
});
