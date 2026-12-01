/**
 * W1-T15471 — A TASK TRIAGED FROM AN INCIDENT DECLARES THE INCIDENT IT ENDS.
 *
 * W1-T15462 gave a task `ends_incidents` and taught the stale daemon to record a declared incident that recurs before
 * the fix loads, but no filing path wrote the field, so the row could never fire. Every incident the SRE lane sees
 * reaches a task one way: a feedback entry with origin `incident#<sha256>` that `rmd triage` files from. The triage
 * harness now stamps that fingerprint on each record the worker proposes for the entry, before the plan-load guard.
 *
 * Criterion 2 drives the real triageCommand, so it lives in test/triage-files-under-the-reserved-id.test.ts, an existing
 * src/run-task.ts importer: this suite imports no run-task module and adds no importer to the affected-suite reach ratchet.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// NAMESPACE import: the W1-T15471 exports do not exist at the merge base, and a named import would fail the whole
// file at load, which reads as "never ran" rather than as a red.
import * as triage from "#src/lib/triage.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const FINGERPRINT = "0123456789abcdef".repeat(4);
const FEEDBACK_ID = `incident-${FINGERPRINT.slice(0, 16)}`;

function record(id: string, origin: string, extra: string[] = []): string {
  return [`- id: ${id}`, `  title: "a fix with a title long enough that a re-serialising writer would fold it onto two lines"`,
    "  repo: remudero", `  origin: "${origin}"`, ...extra, "  depends_on: []", "  type: implement", "  design: |",
    "    NO-INVARIANTS: synthetic fixture", "  verify: auto", "  status: queued", "  attempts: 0",
    "  files: [test/x.test.ts]", "  acceptance:", '    - claim: "it holds"', '      proof: "unit test: it holds"', ""].join("\n");
}

test("W1-T15471 criterion 1: a record triaged from an incident entry gains ends_incidents, and nothing else moves", () => {
  assert.equal(triage.feedbackIncidentFingerprint(`incident#${FINGERPRINT}`), FINGERPRINT);
  assert.equal(triage.feedbackIncidentFingerprint("cli"), undefined);
  assert.equal(triage.feedbackIncidentFingerprint(`incident#${FINGERPRINT.slice(0, 16)}`), undefined, "only the full sha256 origin");

  const mine = record("W1-T1", `feedback#${FEEDBACK_ID}`);
  const other = record("W1-T2", "feedback#cli-1");
  const declared = record("W1-T3", `feedback#${FEEDBACK_ID}`, ['  ends_incidents: ["fedcba9876543210"]']);
  const out = triage.stampIncidentFix(mine + other + declared, FEEDBACK_ID, FINGERPRINT);
  assert.deepEqual(out.stamped, ["W1-T1"], "only the entry's own record, and never over a declaration already written");
  const line = `  ends_incidents: ["${FINGERPRINT}"]\n`;
  assert.equal(out.text, mine.replace(`  origin: "feedback#${FEEDBACK_ID}"\n`, `$&${line}`) + other + declared, "one added line, under origin");
  const plan = loadPlanFromYaml(out.text, "stamped.yaml");
  assert.deepEqual(plan.byId.get("W1-T1")?.ends_incidents, [FINGERPRINT]);
  assert.equal(plan.byId.get("W1-T2")?.ends_incidents, undefined);
  assert.deepEqual(plan.byId.get("W1-T3")?.ends_incidents, ["fedcba9876543210"]);

  // The first key of a record and a file with no final newline still get a line at the key's own indent.
  const first = `- origin: "feedback#${FEEDBACK_ID}"\n  id: W1-T4`;
  assert.equal(triage.stampIncidentFix(first, FEEDBACK_ID, FINGERPRINT).text,
    `- origin: "feedback#${FEEDBACK_ID}"\n  ends_incidents: ["${FINGERPRINT}"]\n  id: W1-T4`);
  const last = `- id: W1-T5\n  origin: feedback#${FEEDBACK_ID}`;
  assert.equal(triage.stampIncidentFix(last, FEEDBACK_ID, FINGERPRINT).text, `${last}\n  ends_incidents: ["${FINGERPRINT}"]\n`);
  // A flow-style record, and text that does not parse, are left as written.
  for (const text of [`- {id: W1-T6, origin: "feedback#${FEEDBACK_ID}"}\n`, `- id: W1-T7\n  origin: [\n`]) {
    assert.deepEqual(triage.stampIncidentFix(text, FEEDBACK_ID, FINGERPRINT), { text, stamped: [] });
  }

  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t15471-`));
  try {
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    mkdirSync(join(root, "plan", "feedback"), { recursive: true });
    writeFileSync(join(root, "plan", "tasks.d", "W1-T1-fix.yaml"), mine);
    writeFileSync(join(root, "plan", "tasks.d", "W1-T2-other.yaml"), other);
    writeFileSync(join(root, "plan", "feedback", `${FEEDBACK_ID}.yaml`), `origin: feedback#${FEEDBACK_ID}\n`);
    const changed = ["plan/tasks.d/W1-T1-fix.yaml", "plan/tasks.d/W1-T2-other.yaml", `plan/feedback/${FEEDBACK_ID}.yaml`, "plan/tasks.d/W1-T9-gone.yaml"];
    assert.deepEqual(triage.stampTriagedIncidentFixes(root, changed, { id: FEEDBACK_ID, origin: "cli" }), [], "no incident, no stamp");
    assert.equal(readFileSync(join(root, "plan", "tasks.d", "W1-T1-fix.yaml"), "utf8"), mine);
    assert.deepEqual(triage.stampTriagedIncidentFixes(root, changed, { id: FEEDBACK_ID, origin: `incident#${FINGERPRINT}` }), ["W1-T1"]);
    assert.match(readFileSync(join(root, "plan", "tasks.d", "W1-T1-fix.yaml"), "utf8"), new RegExp(`ends_incidents: \\["${FINGERPRINT}"\\]`));
    assert.equal(readFileSync(join(root, "plan", "tasks.d", "W1-T2-other.yaml"), "utf8"), other);
    assert.equal(readFileSync(join(root, "plan", "feedback", `${FEEDBACK_ID}.yaml`), "utf8"), `origin: feedback#${FEEDBACK_ID}\n`, "a feedback file is not a task shard");
    // A missing shard is skipped; any other open failure is not swallowed.
    mkdirSync(join(root, "plan", "tasks.d", "W1-T8-dir.yaml"));
    assert.throws(() => triage.stampTriagedIncidentFixes(root, ["plan/tasks.d/W1-T8-dir.yaml"], { id: FEEDBACK_ID, origin: `incident#${FINGERPRINT}` }), { code: "EISDIR" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
