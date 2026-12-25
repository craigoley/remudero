/**
 * W1-T17654 — A WIPE-TEST ARM'S ESCALATION PAGES NO ONE.
 *
 * OBSERVED 2026-12-21: six open ops issues were arm pages (wt-sbx-27 CAPPED among them). An arm may not merge by design
 * and the pair already closes its PR, so an escalation whose task is an arm subject is a ledger row only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { escalate, ghIssueGateway, type Escalation, type EscalationDestinationRead } from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { isWipeTestArmSubject } from "#src/lib/wipe-test.js";

const OPS = "craigoley/remudero-ops";
const toOps: EscalationDestinationRead = () => ({ outcome: "named", repository: OPS });

function escalation(taskId: string): Escalation {
  return {
    class: "BLOCKED", taskId,
    summary: `${taskId} hit its attempt cap`,
    detail: `The run for ${taskId} stopped at its cap.`,
    options: [{ label: "retry", detail: "run it again" }, { label: "drop", detail: "abandon it" }],
    recommendation: "retry",
  };
}

/** A `gh` stand-in that records each call and every issue it was asked to create. */
function fakeGh() {
  const created: string[][] = [];
  const exec = (args: string[]): string => {
    if (args[0] === "issue" && args[1] === "create") {
      created.push(args);
      return `https://github.com/${OPS}/issues/${created.length}\n`;
    }
    if (args[0] === "api") return "[]";
    return "";
  };
  return { created, exec };
}

function ledger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17654-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.ndjson");
  const rows = () => {
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch { return []; }
    return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  return { path, rows };
}

test("W1-T17654 criterion 1: a wipe-test arm escalation opens no issue and records why", (t) => {
  const gh = fakeGh();
  const { path, rows } = ledger(t);
  const issues = ghIssueGateway("craigoley", "remudero", { exec: gh.exec, destination: toOps });
  const url = withLiveWritesAllowed(() => escalate(escalation("wt-sbx-27"), { issues, ledgerPath: path, runId: "wt-sbx-27-1" }));
  assert.equal(url, "");
  assert.equal(gh.created.length, 0, "no issue is created for an arm subject");
  const row = rows().find((r) => r.step === "escalation.not_filed");
  assert.equal(row?.reason, "wipe-test-arm");
  assert.equal(row?.task_id, "wt-sbx-27");
  assert.equal(row?.class, "BLOCKED");
  assert.equal(row?.summary, "wt-sbx-27 hit its attempt cap");
  assert.equal(rows().some((r) => r.step === "escalation.issue_opened"), false);
});

test("W1-T17654 invariant: an escalation for another task still opens its issue", (t) => {
  const gh = fakeGh();
  const { path, rows } = ledger(t);
  const issues = ghIssueGateway("craigoley", "remudero", { exec: gh.exec, destination: toOps });
  const url = withLiveWritesAllowed(() => escalate(escalation("W1-T14945"), { issues, ledgerPath: path, runId: "RUN-1" }));
  assert.match(url, /^https:\/\/github\.com\/craigoley\/remudero-ops\/issues\/1$/);
  assert.equal(gh.created.length, 1);
  assert.equal(rows().some((r) => r.step === "escalation.not_filed"), false);
  for (const id of ["wt-sbx-", "wt-sbx-2a", "xwt-sbx-2", "W1-T1", "run-wt-sbx-2-5", "wt-sbx-2\n"]) {
    assert.equal(isWipeTestArmSubject(id), false, id);
  }
  assert.equal(isWipeTestArmSubject("wt-sbx-0"), true);
});
