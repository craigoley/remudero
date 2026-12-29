import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import type { FeedbackEntry } from "#src/lib/feedback.js";
import { readQueuedFeedbackRecords } from "#src/lib/feedback-landing.js";
import { runSessionDraftPass, type SessionDraftPorts } from "#src/lib/triage-session-drafts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19807: the symptom is still recorded when its failure occurs", async (t) => {
  for (const failure of ["proof", "sizing", "landing"] as const) {
    const { dir: root } = ownedFixtureDir(t, `session-draft-refused-${failure}`);
    mkdirSync(join(root, "plan"), { recursive: true });
    writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
    const id = "fb-1798000000000-aaaaaa";
    const path = `plan/feedback/${id}.yaml`;
    const entry: FeedbackEntry = {
      id, ts: new Date().toISOString(), raw: "file this task", attachments: [], origin: "cli", status: "new", proposal_pr: null,
      task_draft: stringify([{
        title: "The wave counter shows the current wave", repo: "remudero", depends_on: [], priority: 1, type: "implement",
        files: failure === "sizing"
          ? ["src/hud.ts", "test/hud/one.test.ts", "test/hud/two.test.ts"]
          : ["src/hud.ts", "test/hud/the-wave-counter-shows-the-current-wave.test.ts"],
        design: "NO-INVARIANTS: the counter is new.",
        acceptance: [{ claim: "the counter shows the current wave", proof: failure === "proof"
          ? "manual-free check: the report quotes the title of the test at test/serve-orphan-teardown.test.ts"
          : "unit test: the counter shows the current wave" }],
        rationale: "OBSERVED: the counter stays at wave one.",
      }]),
    };
    const rows: Array<Record<string, unknown>> = [];
    const reserved: string[] = [];
    const released: string[] = [];
    const ports: SessionDraftPorts = {
      stateDir: join(root, "state"), stateRoot: root, repo: "remudero",
      destination: () => ({ outcome: "named", owner: "acme", repo: "ops", checkoutDir: root, kinds: ["task", "feedback"] }),
      git: () => async (args) => args[0] === "grep" ? `refs/remotes/origin/main:${path}\n`
        : args[0] === "show" ? stringify(entry) : "main-sha",
      catalog: async () => ({ tasks: [], byId: new Map() }),
      pathExists: (path) => path === "src/hud.ts",
      reserve: async () => { reserved.push("W1-T90001"); return "W1-T90001"; },
      release: async (id) => { released.push(id); },
      land: async (_at, input) => {
        assert.equal(failure, "landing", "invalid drafts must fail before landing");
        return { landed: [], waiting: [], setAside: [], pushed: false,
          refused: [{ path: input.relPath, reason: "the plan preflight refused it: [lint-plan] new-shard-rule-suite" }] };
      },
      log: (step, extra) => { rows.push({ step, ...extra }); },
    };
    await runSessionDraftPass(ports);
    const answer = readQueuedFeedbackRecords(root).get(path) as unknown as FeedbackEntry;
    assert.equal(answer.status, "rejected");
    assert.match(answer.draft_outcome!, failure === "proof" ? /does not start with/
      : failure === "sizing" ? /sizing: spans/ : /new-shard-rule-suite/);
    assert.deepEqual(rows.filter((row) => row.step === "session_draft.refused"), [
      { step: "session_draft.refused", feedback_id: id, outcome: answer.draft_outcome },
    ]);
    assert.deepEqual(reserved, failure === "landing" ? ["W1-T90001"] : []);
    assert.deepEqual(released, reserved);
  }
});
