import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
// @ts-expect-error -- the gate is a plain CI script with no type declarations.
import { formatHolderConflictLine } from "#scripts/task-id-existence-check.mjs";
import { fixedClock } from "#src/lib/clock.js";
import type { FeedbackEntry } from "#src/lib/feedback.js";
import { readQueuedFeedbackRecords, type TaskFileRefusal } from "#src/lib/feedback-landing.js";
import { runSessionDraftPass, sessionDraftRecord, sessionDraftsDue, type SessionDraftPorts } from "#src/lib/triage-session-drafts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function host(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "scout-session-draft-refused");
  const entry: FeedbackEntry = {
    id: "fb-1798000000000-aaaaaa", ts: new Date().toISOString(), raw: "file this task",
    attachments: [], origin: "cli", status: "new", proposal_pr: null,
    task_draft: stringify([{
      title: "The wave counter shows the current wave", repo: "remudero", depends_on: [], priority: 1, type: "implement",
      files: ["src/hud.ts", "test/hud/the-wave-counter-shows-the-current-wave.test.ts"],
      design: "NO-INVARIANTS: the counter is new.",
      acceptance: [{ claim: "the counter shows the current wave", proof: "unit test: the counter shows the current wave" }],
      rationale: "OBSERVED: the counter stays at wave one.",
    }]),
  };
  const path = `plan/feedback/${entry.id}.yaml`;
  const rows: Array<Record<string, unknown>> = [];
  const reserved: string[] = [];
  const released: string[] = [];
  const attempts: string[] = [];
  const world = { now: Date.now(), failures: [] as NonNullable<TaskFileRefusal["failures"]> };
  const ports: SessionDraftPorts = {
    stateDir: join(root, "state"), stateRoot: root, repo: "remudero",
    destination: () => ({ outcome: "named", owner: "acme", repo: "ops", checkoutDir: root, kinds: ["task", "feedback"] }),
    git: () => async (args) => args[0] === "grep" ? `refs/remotes/origin/main:${path}\n` : args[0] === "show" ? stringify(entry) : "main-sha",
    catalog: async () => ({ tasks: [], byId: new Map() }), pathExists: (path) => path === "src/hud.ts",
    reserve: async () => { const id = `W1-T${90001 + reserved.length}`; reserved.push(id); return id; },
    release: async (id) => void released.push(id),
    land: async (_at, input) => {
      attempts.push(input.content);
      return world.failures.length > 0
        ? { landed: [], waiting: [], refused: [{ path: input.relPath, reason: `the plan preflight refused it: ${world.failures.map((f) => f.firstLine).join("; ")}`, failures: world.failures }], setAside: [], pushed: false }
        : { landed: [input.relPath], waiting: [], refused: [], setAside: [], pushed: true, prUrl: "https://github.com/acme/ops/pull/1" };
    },
    log: (step, extra) => void rows.push({ step, ...extra }), get clock() { return fixedClock(world.now); },
  };
  const answer = () => readQueuedFeedbackRecords(root).get(path) as unknown as FeedbackEntry | undefined;
  return { ports, world, rows, reserved, released, attempts, answer, entry };
}

const unreadable = (id: string) => `the plan preflight refused it: [task-id-existence] task-id-existence: FAILED -- the following added id(s) are HELD by a different reservation holder:\n  ${id} -- ${formatHolderConflictLine({ reason: `could not fetch refs/rmd-id/${id}` })}`;

test("W1-T19807: session_draft.refused no longer recurs", async (t) => {
  for (const id of ["W1-T18868", "W1-T<n>"]) {
    const f = host(t);
    // The former preflight and answer writer produced this rejected entry on main.
    f.entry.status = "rejected";
    f.entry.draft_outcome = unreadable(id);
    const aside = join(f.ports.stateRoot, "state/task-files-landing-refused/plan/tasks.d/old.yaml");
    mkdirSync(join(aside, ".."), { recursive: true });
    writeFileSync(aside, sessionDraftRecord(f.entry, "W1-T18868"));
    writeFileSync(`${aside}.meta.json`, JSON.stringify({ reason: f.entry.draft_outcome }));
    assert.equal(await sessionDraftsDue(f.ports), true);
    await runSessionDraftPass(f.ports);
    assert.equal(f.answer()!.status, "accepted", "a historical failed read must not strand a valid draft");
    assert.equal(f.answer()!.draft_outcome, "W1-T90001");
    assert.deepEqual(f.reserved, ["W1-T90001"]);
    assert.equal(f.rows.some((r) => r.step === "session_draft.refused"), false);
    assert.equal(await sessionDraftsDue(f.ports), false);
    await runSessionDraftPass(f.ports);
    assert.equal(f.attempts.length, 1, "the queued acceptance prevents a second filing");
  }
});

test("historical refusals with a confirmed conflict or another failure stay rejected", async (t) => {
  for (const reason of [
    undefined,
    unreadable("W1-T18868").replace("could not fetch refs/rmd-id/W1-T18868", "malformed value for branch"),
    `${unreadable("W1-T18868")}; [lint-plan] the record is wrong`,
    `${unreadable("W1-T18868")}\n  W1-T18869 -- reserved by another-filer, while this filing is task-files`,
    `${unreadable("W1-T18868")}\ntask-id-existence: FAILED -- another finding`,
    "the plan destination gate refused it: acceptance item 1 has no proof prefix",
  ]) {
    const f = host(t);
    f.entry.status = "rejected";
    f.entry.draft_outcome = reason;
    assert.equal(await sessionDraftsDue(f.ports), false);
    await runSessionDraftPass(f.ports);
    assert.deepEqual(f.reserved, []);
    assert.equal(f.answer(), undefined);
    assert.equal(f.entry.draft_outcome, reason);
  }
});

test("W1-T19807: the symptom is still recorded when its failure occurs", async (t) => {
  for (const failures of [
    [{ check: "task-id-existence" as const, firstLine: `W1-T90001 -- ${formatHolderConflictLine({ holderBranch: "another-filer", filerBranch: "task-files" })}` }],
    [{ check: "task-id-existence" as const, firstLine: `W1-T90001 -- ${formatHolderConflictLine({ reason: "malformed value for branch" })}` }],
  ]) {
    const f = host(t);
    f.entry.status = "rejected";
    f.entry.draft_outcome = unreadable("W1-T18868");
    f.world.failures = failures;
    await runSessionDraftPass(f.ports);
    assert.equal(f.answer()!.status, "rejected");
    assert.deepEqual(f.released, ["W1-T90001"]);
    const refused = f.rows.filter((r) => r.step === "session_draft.refused");
    assert.equal(refused.length, 1);
    assert.equal(refused[0]!.outcome, f.answer()!.draft_outcome);
    assert.match(String(refused[0]!.outcome), /holder/);
    assert.equal(await sessionDraftsDue(f.ports), false, "a genuine refusal is not retried as a failed read");
  }
});
