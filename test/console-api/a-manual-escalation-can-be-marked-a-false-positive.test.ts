import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardRow } from "#src/lib/board.js";
import { projectHumanGates, type HumanGateObservation } from "#src/lib/human-gate.js";
import { escalationClasses, escalationDecisions } from "#src/lib/now-decisions.js";

const task: BoardRow = {
  taskId: "W1-T1", title: "rotate the key", status: "blocked", risk: "medium",
  needsHuman: true, escalationIssueUrl: "https://github.com/o/r/issues/1",
  escalationTitle: "[MANUAL] W1-T1: rotate the key",
} as BoardRow;
const opened = escalationClasses([
  { step: "escalation.issue_opened", task_id: task.taskId, class: "MANUAL", ts: "2026-09-30T10:00:00.000Z" },
]);

test("W1-T10735: a manual escalation is offered approve and mark-handled with a disposition", () => {
  for (const [instance, isCore, prefix] of [["core", true, "/v1"], ["site", false, "/v1/i/site"]] as const) {
    const decisions = escalationDecisions(instance, [task], opened, isCore);
    assert.deepEqual(decisions, [{
      id: "manual:W1-T1:https://github.com/o/r/issues/1", kind: "manual_approval", instance, taskId: "W1-T1",
      title: "[MANUAL] W1-T1: rotate the key", prompt: "[MANUAL] W1-T1: rotate the key", askedAt: "2026-09-30T10:00:00.000Z",
      answer: { method: "POST", path: `${prefix}/manual/approve`, tier: "high",
        fields: { taskId: "W1-T1", issueUrl: "https://github.com/o/r/issues/1" }, input: "none" },
    }, {
      id: "escalation:W1-T1:https://github.com/o/r/issues/1", kind: "escalation", instance, taskId: "W1-T1",
      title: "[MANUAL] W1-T1: rotate the key", prompt: "[MANUAL] W1-T1: rotate the key", askedAt: "2026-09-30T10:00:00.000Z",
      options: ["acted", "false_positive", "duplicate", "snoozed_until"],
      answer: { method: "POST", path: `${prefix}/escalation/mark-handled`, tier: "low",
        fields: { taskId: "W1-T1", issueUrl: "https://github.com/o/r/issues/1", class: "MANUAL" }, input: "choice" },
    }]);
  }
});

test("W1-T10735: a manual escalation offered two answers is still one human gate", () => {
  for (const [instance, isCore] of [["core", true], ["site", false]] as const) {
    const decisions = escalationDecisions(instance, [task], opened, isCore);
    assert.equal(decisions.length, 2, "both answers must exist before counting gates");
    const gates = decisions.map((decision): HumanGateObservation => ({
      kind: decision.kind === "grill" ? "feedback_grill" : decision.kind,
      subject: decision.kind === "task_question" ? decision.id : decision.taskId ?? decision.answer.fields.replyTo ?? decision.id,
      ownerSurface: "inbox", openedAt: decision.askedAt ?? null,
      url: decision.answer.fields.issueUrl ?? null,
      reason: decision.prompt.split("\n").find((line) => line.trim() !== "")?.trim() ?? decision.title,
      resolutionVerb: decision.kind === "manual_approval" ? "approve" : decision.kind === "escalation" ? "mark_handled" : "answer",
    }));
    const projection = projectHumanGates([{ name: "escalations", instance, state: "complete", gates }]);
    assert.equal(projection.gates.length, 1);
    assert.deepEqual(projection.count.inbox, { count: 1 });
    assert.deepEqual(projection.count.changeManagement, { count: 0 });
    assert.equal(projection.gates[0]!.url, task.escalationIssueUrl);
  }
});
