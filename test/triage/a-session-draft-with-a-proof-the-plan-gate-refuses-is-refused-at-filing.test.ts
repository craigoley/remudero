import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import type { FeedbackEntry } from "#src/lib/feedback.js";
import { readQueuedFeedbackRecords, stagedTaskFiles } from "#src/lib/feedback-landing.js";
import { runSessionDraftPass, type SessionDraftPorts } from "#src/lib/triage-session-drafts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

async function pass(t: TestContext, proof = "manual-free check: the report quotes the title of the test at test/serve-orphan-teardown.test.ts") {
  const { dir: root } = ownedFixtureDir(t, "session-draft-plan-gate");
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  const id = "fb-1798000000000-aaaaaa";
  const path = `plan/feedback/${id}.yaml`;
  const entry: FeedbackEntry = {
    id, ts: new Date().toISOString(), raw: "file this task", attachments: [], origin: "cli", status: "new", proposal_pr: null,
    task_draft: stringify([{
      title: "The wave counter shows the current wave", repo: "remudero", depends_on: [], priority: 1, type: "implement",
      files: ["src/hud.ts", "test/hud/the-wave-counter-shows-the-current-wave.test.ts"],
      design: "NO-INVARIANTS: the counter is new.",
      acceptance: [{ claim: "the counter shows the current wave", proof }],
      rationale: "OBSERVED: the counter stays at wave one.",
    }]),
  };
  const reserved: string[] = [];
  const landed: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const ports: SessionDraftPorts = {
    stateDir: join(root, "state"), stateRoot: root, repo: "remudero",
    destination: () => ({ outcome: "named", owner: "acme", repo: "ops", checkoutDir: root, kinds: ["task", "feedback"] }),
    git: () => async (args) => {
      if (args[0] === "grep") return `refs/remotes/origin/main:${path}\n`;
      if (args[0] === "show") return stringify(entry);
      return "main-sha";
    },
    catalog: async () => ({ tasks: [], byId: new Map() }),
    pathExists: (path) => path === "src/hud.ts",
    reserve: async () => { reserved.push("W1-T90001"); return "W1-T90001"; },
    release: async () => assert.fail("nothing should release an id"),
    land: async (_at, input) => {
      landed.push(input.relPath);
      return { landed: [input.relPath], waiting: [], refused: [], setAside: [], pushed: true, prUrl: "https://github.com/acme/ops/pull/1" };
    },
    log: (step, extra) => void rows.push({ step, ...extra }),
  };
  await runSessionDraftPass(ports);
  return { reserved, landed, rows, staged: stagedTaskFiles(root),
    answer: readQueuedFeedbackRecords(root).get(path) as unknown as FeedbackEntry };
}

test("session draft plan gate criterion 1: a proof with another prefix is refused at filing and the criterion is named", async (t) => {
  const f = await pass(t);
  assert.equal(f.answer.status, "rejected");
  assert.match(f.answer.draft_outcome!, /criterion 1 .*the counter shows the current wave/);
  assert.match(f.answer.draft_outcome!, /does not start with/);
  assert.ok(f.rows.some((row) => row.step === "session_draft.refused" && row.outcome === f.answer.draft_outcome));
});

test("session draft plan gate criterion 2: a refused draft is given no id and no plan pull request", async (t) => {
  const f = await pass(t);
  assert.deepEqual(f.reserved, []);
  assert.deepEqual(f.landed, []);
  assert.deepEqual(f.staged, []);
  assert.equal(f.answer.proposal_pr, null);
  assert.equal(f.answer.status, "rejected");
});

test("session draft plan gate accepts both supported proof prefixes", async (t) => {
  for (const proof of ["unit test: the counter shows the current wave", "grep: current wave in src/hud.ts"]) {
    const f = await pass(t, proof);
    assert.equal(f.answer.status, "accepted");
    assert.deepEqual(f.reserved, ["W1-T90001"]);
    assert.equal(f.landed.length, 1);
  }
});
