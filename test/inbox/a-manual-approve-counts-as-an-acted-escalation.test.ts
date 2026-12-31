import assert from "node:assert/strict";
import test from "node:test";
import { escalationClassesInLedger, escalationClassPrecision } from "#src/lib/escalation-precision.js";

test("W1-T10738: a manual approve counts as an acted sample for its class", () => {
  const first = "https://example.com/issues/1";
  const lines = [
    { step: "escalation.issue_opened", issue_url: first, class: "MANUAL" },
    { step: "panel.manual_approved", issue_url: first },
    { step: "panel.manual_approved", issue_url: "https://example.com/issues/2" },
    { step: "panel.escalation_marked_handled", issue_url: "https://example.com/issues/3", class: "MANUAL", disposition: "false_positive" },
  ];

  assert.deepEqual(escalationClassPrecision(lines, "MANUAL"), {
    class: "MANUAL",
    sampleSize: 3,
    actedCount: 2,
    precision: 2 / 3,
  });
});

test("W1-T10738: an approve and a mark-handled for one issue are one sample", () => {
  const issue_url = "https://example.com/issues/1";
  const approval = { step: "panel.manual_approved", issue_url };
  const handled = { step: "panel.escalation_marked_handled", issue_url, class: "MANUAL", disposition: "false_positive" };

  for (const lines of [[approval, handled], [handled, approval]]) {
    assert.deepEqual(escalationClassPrecision(lines, "MANUAL"), {
      class: "MANUAL",
      sampleSize: 1,
      actedCount: 0,
      precision: 0,
    });
  }
  assert.deepEqual(escalationClassesInLedger([approval]), ["MANUAL"]);
});

test("W1-T10738: repeated approvals count once for the newest opening's class", () => {
  const issue_url = "https://example.com/issues/1";
  const approval = { step: "panel.manual_approved", issue_url };
  const lines = [
    { step: "escalation.issue_opened", issue_url, class: "MANUAL" },
    { step: "escalation.issue_opened", issue_url, class: "BLOCKED" },
    approval,
    approval,
    { step: "panel.manual_approved" },
  ];

  assert.deepEqual(escalationClassesInLedger(lines), ["BLOCKED"]);
  assert.deepEqual(escalationClassPrecision(lines, "BLOCKED"), {
    class: "BLOCKED",
    sampleSize: 1,
    actedCount: 1,
    precision: 1,
  });
});
