import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";

import type { Task } from "#src/lib/plan.js";
import * as gardener from "#src/lib/plan-gardener.js";
import type { PlanGardenAction, PlanInventory } from "#src/lib/plan-gardener.js";

const SUBJECT = "W1-T9407";
const FOLLOWUP = "W1-T15257";
const REPO = "/nonexistent";
const SHARD = `plan/tasks.d/${FOLLOWUP}-restore-record.yaml`;

// The routed follow-up's original title, files and folded rationale, read from its ops record.
const amendmentShard = `- id: W1-T15257
  title: "Restore the held task record in plan/tasks.yaml with files widened to cover src/lib/sweep.ts and src/lib/prompt-render.ts"
  status: queued
  files:
    - plan/tasks.yaml
  origin: architect
  rationale: >-
    From the 2026-11-25 follow-up on W1-T9407-1795572519079, ratified via rmd approve:

    follow-up harvest [task]: widen or split W1-T9407's \`files:\` to cover \`src/lib/sweep.ts\` and
    \`src/lib/prompt-render.ts\`, or re-scope it per failing-test class. The task stays held until
    the record changes. — from W1-T9407 (run W1-T9407-1795572519079, head
    5ee2ba176b7ce0131234d162b67a365377b01979)
`;
const retirementLine = "  retirement: retired  # retired by rule 2 (cause stopped) of the operator's mechanical rulings (2026-10-21, W1-T10371): the symptom had 0 occurrence(s) across 7 day(s), never seen. Retired by the machine-filing judge, 2026-11-26T18:54:46.853Z";

function task(over: Partial<Task> & { id: string }): Task {
  return { title: "work", repo: "remudero", type: "implement", depends_on: [], status: "queued", ...over } as Task;
}

const amendment = (over: Partial<Task> = {}) => task({ ...(parse(amendmentShard) as Task[])[0]!, ...over });
const retired = () => task((parse(`- id: ${SUBJECT}\n  status: blocked\n${retirementLine}\n`) as Task[])[0]!);

function inventory(all: Task[], ops?: Task[]): PlanInventory {
  const everything = [...all, ...(ops ?? [])];
  return {
    open: everything.filter((t) => t.status === "queued" && !t.retirement),
    all: everything,
    shards: new Map([[FOLLOWUP, SHARD]]),
    ...(ops ? { ops: { pin: "pin", tasks: ops, shards: new Map(), sources: new Map() } } : {}),
  };
}

function withdrawn(inv = inventory([amendment()], [retired()]), state = "retired (retired)"): PlanGardenAction {
  const actions = gardener.retirementCandidates(inv, REPO);
  assert.deepEqual(actions, [{
    class: "retire", target: FOLLOWUP, retirement: "withdrawn",
    reason: `It only amends the record of ${SUBJECT}, which is ${state}, so the amendment is moot.`,
  }]);
  return actions[0]!;
}

test("W1-T17530 criterion 1: the routed record amendment is withdrawn after its ops subject retired", () => {
  const inv = inventory([amendment()], [retired()]);
  const action = withdrawn(inv);
  assert.deepEqual(gardener.planCandidates(inv, REPO), [action], "the proposal reaches the normal landing candidates");
  assert.equal(inv.open[0]!.status, "queued", "proposing an action does not mutate the inventory");
  withdrawn(inventory([amendment()], [task({ ...retired(), retirement: "withdrawn" })]), "retired (withdrawn)");
});

test("W1-T17530 criterion 2: merged or done subjects in either catalog settle suffix and origin follow-ups", () => {
  for (const status of ["merged", "done"] as const) {
    for (const followup of [amendment(), amendment({ rationale: undefined, origin: `followup:${SUBJECT}-1795572519079` })]) {
      const subject = task({ id: SUBJECT, status });
      withdrawn(inventory([subject, followup]), status);
      withdrawn(inventory([followup], [subject]), status);
      withdrawn(inventory([subject], [followup]), status);
      withdrawn(inventory([], [subject, followup]), status);
    }
    const rebuild = task({ id: "W1-T2", title: "redo (held rebuild)", status,
      rationale: `REBUILD of ${SUBJECT}, filed by the sweep (W1-T12709) from https://github.com/acme/remudero/pull/7 at abcdef0123456789: parked.` });
    withdrawn(inventory([amendment()], [retired(), rebuild]), status);
  }
  assert.equal(gardener.followupSubject(amendment({ origin: "followup:W1-T2-1795572519079" })), SUBJECT, "suffix takes precedence");
  for (const origin of ["architect", `followup:${SUBJECT}-179557251907`, `followup:${SUBJECT}-17955725190790`, `followup:${SUBJECT}-1795572519079-extra`]) {
    assert.equal(gardener.followupSubject(amendment({ rationale: undefined, origin })), undefined, origin);
  }
  assert.equal(gardener.followupSubject(amendment({ id: SUBJECT })), undefined, "never its own subject");
  assert.equal(gardener.followupSubject(amendment({ rationale: undefined, origin: `followup:${FOLLOWUP}-1795572519079` })), undefined);
});

test("W1-T17530 criterion 3: live and unknown subjects keep their previous actions and earlier arms keep priority", () => {
  withdrawn();
  for (const subject of [task({ id: SUBJECT }), task({ id: SUBJECT, status: "running" }), task({ id: SUBJECT, status: "blocked" }), undefined]) {
    const records = subject ? [subject] : [];
    assert.deepEqual(gardener.retirementCandidates(inventory([amendment()], records), REPO), []);
    assert.deepEqual(gardener.retirementCandidates(inventory([amendment({ depends_on: ["W1-T2"] }), ...records,
      task({ id: "W1-T2", status: "blocked", retirement: "retired" })]), REPO), [{
      class: "retire", target: FOLLOWUP, retirement: "retired", reason: "It depends on W1-T2, which will never be built.",
    }]);
  }
  assert.deepEqual(gardener.retirementCandidates(inventory([amendment({ depends_on: [SUBJECT] })], [retired()]), REPO), [{
    class: "retire", target: FOLLOWUP, retirement: "retired", reason: `It depends on ${SUBJECT}, which will never be built.`,
  }]);
  const held = amendment({ title: "redo (held rebuild)", rationale: `REBUILD of ${SUBJECT}, filed by the sweep (W1-T12709) from https://github.com/acme/remudero/pull/7 at abcdef0123456789: parked.` });
  assert.deepEqual(gardener.retirementCandidates(inventory([held, task({ id: SUBJECT, status: "merged" })]), REPO), [{
    class: "retire", target: FOLLOWUP, retirement: "withdrawn",
    reason: `It is a held rebuild of ${SUBJECT}, which is merged, so the question it holds is moot.`,
  }]);
  for (const followup of [amendment({ status: "blocked" }), amendment({ retirement: "retired" })]) {
    const inv = inventory([], [retired()]);
    inv.open = [followup];
    assert.deepEqual(gardener.retirementCandidates(inv, REPO), []);
  }
});

test("W1-T17530 criterion 4: recon and diagnose findings are kept when the record amendment would withdraw", () => {
  withdrawn();
  for (const type of ["recon", "diagnose"] as const) {
    assert.deepEqual(gardener.retirementCandidates(inventory([amendment({ type })], [retired()]), REPO), []);
  }
});

test("W1-T17530 criterion 5: only nonempty subject plan paths qualify, ignoring keys and case", () => {
  for (const files of [["plan/tasks.yaml"], ["plan/tasks.yaml#W1-T2"], [`plan/tasks.d/${SUBJECT}-amend.yaml#files`],
    ["plan/tasks.yaml", "plan/notes/w1-t9407-state.md"]]) {
    withdrawn(inventory([amendment({ files })], [retired()]));
  }
  for (const files of [undefined, [], ["src/lib/sweep.ts"], ["plan/tasks.yaml", "test/sweep.test.ts"],
    ["plan/tasks.d/W1-T2-other.yaml"], [`plan/tasks.d/${SUBJECT}0-other.yaml`], [`plan/tasks.d/prefix${SUBJECT}.yaml`],
    [`plan/tasks.d/other.yaml#${SUBJECT}`], [`docs/${SUBJECT}.md`]]) {
    assert.deepEqual(gardener.retirementCandidates(inventory([amendment({ files })], [retired()]), REPO), [], JSON.stringify(files));
  }
});

test("W1-T17530 criterion 6: a live successor keeps the amendment queued until the successor is abandoned", () => {
  const subject = task({ ...retired(), superseded_by: "W1-T2" });
  for (const status of ["queued", "blocked", "merged", "done"] as const) {
    assert.deepEqual(gardener.retirementCandidates(inventory([amendment()], [subject, task({ id: "W1-T2", status })]), REPO), []);
  }
  withdrawn(inventory([amendment()], [subject, task({ id: "W1-T2", status: "blocked", retirement: "retired" })]));
});

test("W1-T17530 criterion 7: applying the proposal blocks and withdraws the shard and names its subject", () => {
  const action = withdrawn();
  const text = gardener.planGardenEdit(amendmentShard, action);
  assert.ok(text);
  const [record] = parse(text) as Task[];
  assert.equal(record!.status, "blocked");
  assert.equal(record!.retirement, "withdrawn");
  assert.equal(record!.title, amendment().title);
  assert.equal(record!.rationale, amendment().rationale);
  assert.match(text, /^  # plan gardener: retire W1-T15257 — .*W1-T9407.*retired \(retired\)/m);
});
