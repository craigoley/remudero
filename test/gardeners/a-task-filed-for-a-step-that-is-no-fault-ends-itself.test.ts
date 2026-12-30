import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { preDispatchContractRevision } from "#src/lib/dispatch-repair.js";
import { parseExpectedSymptom, readSymptomRows, symptomRowKinds, symptomWriters } from "#src/lib/expected-symptom.js";
import { runGardenAsync, type GardenerDeps, type GardenLandOpts } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { PrOpenRefusedError, recordRefusedPrOpen } from "#src/lib/pr-open.js";
import { REDESIGN_JUDGED_STEP, redesignGardenSpec } from "#src/lib/redesign-gardener.js";
import { taskRulingPin } from "#src/lib/task-linter.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ID = "W1-T100";
const SHARD = `plan/tasks.d/${ID}-example.yaml`;
const SOURCE = "src/lib/example.ts";
const TEST = "test/example.test.ts";
const STEP = "example.revert_refused";
const NOW = fixedClock(Date.parse("2026-12-30T12:00:00Z"));
const INTENT = "// A revert that conflicts is refused on purpose: a person resolves it.";
const WRITER = `${INTENT}\nexport const refuse = (log: (step: string) => void) => log("${STEP}");\n`;
const UNCONFIRMED = "origin/main does not confirm the task is done or overtaken";

const unruled = (over: { origin?: string; claim?: string }) => [
  `- id: ${ID}`, `  title: ${STEP} keeps landing`, "  repo: remudero", "  type: implement", "  verify: auto", "  risk: low", "  priority: 1.3",
  `  ledger_evidence: {steps: ["${STEP}"], window_days: 7}`,
  `  # refusal-amendment (${ID}, run run-example, 2026-12-30T08:00:00.000Z): the worker refused criterion 1 [outside-declared-files] — proposed widen-files`,
  "  #   worker evidence: the refusal is written elsewhere.",
  "  #   this task is held from dispatch until its record changes; an Architect must make the change above",
  "  status: queued", "  attempts: 0", "  author_class: machine", `  origin: "${over.origin ?? `scout:${STEP}`}"`,
  "  files:", `    - ${SOURCE}`, `    - ${TEST}`,
  "  acceptance:", `    - claim: "${over.claim ?? `${STEP} stops recurring: its cause is fixed rather than its rows hidden`}"`, `      proof: "unit test: ${ID}: ${STEP} no longer recurs"`,
  "",
].join("\n");
/** The record as the machine-filing judge released it: a machine record lands at `verify: auto` only with a ruling pinned to it. */
const record = ({ ruling = "rule-3-low-privilege", ...over }: { origin?: string; claim?: string; ruling?: string } = {}) => [
  unruled(over).trimEnd(), "  risk_ruling:", `    verdict: "${ruling}"`, "    action: proceed", "    confidence: 1", "    reasons:", '      - "stated"',
  '    judged_at: "2026-12-29T00:00:00.000Z"', `    pin: "${taskRulingPin(parseTasksFromYaml(unruled(over), SHARD)[0]!)}"`, "",
].join("\n");

const RETIRE = { verdict: "retire", retirement: "withdrawn", reason: "The rows record reverts refused on purpose." };
const EXPECTED = { verdict: "expected", reason: "A conflicting revert is refused by design.", quote: INTENT };

interface Case {
  text?: string;
  changed?: string[];
  /** The record the refused build was made from, when it isn't the present one. */
  builtFrom?: string;
  source?: string;
  rows?: number;
  architect?: object;
  second?: object;
}

/** One redesign pass over the held scout task, on a main that holds its writer and a ledger that holds its rows. */
async function pass(t: TestContext, { text = record(), changed = [TEST], builtFrom = text, source = WRITER, rows: landedRows = 2, architect = RETIRE, second = EXPECTED }: Case = {}) {
  const { dir: root } = gitRepo({ scope: t, seedCommit: false, kind: "redesign-expected-symptom" });
  for (const dir of ["plan/tasks.d", "src/lib", "test", "state"]) mkdirSync(join(root, dir), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd: root, encoding: "utf8", stdio: "pipe" });
  writeFileSync(join(root, SHARD), text);
  writeFileSync(join(root, SOURCE), source);
  writeFileSync(join(root, TEST), "export {};\n");
  git("add", "plan", "src", "test");
  git("commit", "--quiet", "-m", "file the task");
  git("update-ref", "refs/remotes/origin/main", "HEAD");

  const ledger: Array<Record<string, unknown>> = Array.from({ length: landedRows }, (_, i) =>
    ({ ts: `2026-12-29T0${i}:00:00.000Z`, step: STEP, task_id: "DAEMON", reason: `git revert of commit ${i} did not apply cleanly` }));
  // The row a real refusal writes, so the reader and the writer agree on its fields.
  recordRefusedPrOpen(new PrOpenRefusedError("branch-gap", "the proof fails at head"), {
    taskId: ID, branch: `run-${ID}-100`, headSha: "b".repeat(40), changedFiles: changed, declaredFiles: [SOURCE, TEST],
    contractRevision: preDispatchContractRevision(parseTasksFromYaml(builtFrom, SHARD)[0]!),
  }, (step, fields) => { ledger.push({ ts: "2026-12-30T07:55:00.000Z", task_id: ID, step, ...fields }); },
  { issues: { create: () => { throw new Error("no page is due"); }, listOpen: () => [] }, ledgerPath: join(root, "state/ledger.ndjson"), runId: "run-example" });
  writeFileSync(join(root, "state/ledger.ndjson"), ledger.map((row) => `${JSON.stringify(row)}\n`).join(""));

  const landed: GardenLandOpts[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const questions: string[] = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir: join(root, "state"), clock: NOW, seed: 1, mergedPlanLint: () => undefined,
    log: (step, fields) => { rows.push({ step, ...fields }); },
    escalate: (question) => { questions.push(question.taskId!); return "https://example.test/issues/1"; },
    openWorkspace: () => ({ root, land: (opts) => { landed.push(opts); return "https://example.test/pull/100"; }, dispose: () => {} }),
  };
  const shard = () => readFileSync(join(root, SHARD), "utf8");
  const filed = parseTasksFromYaml(shard(), SHARD)[0]!;
  await runGardenAsync(redesignGardenSpec(deps, {
    plan: () => ({ open: [filed], all: [filed], shards: new Map([[ID, SHARD]]) }),
    judgeText: async (prompt) => {
      prompts.push(prompt);
      return prompt.includes("SYMPTOM:") ? `SYMPTOM: ${JSON.stringify(second)}` : `REDESIGN: ${JSON.stringify(architect)}`;
    },
  }), deps);
  return { root, shard: shard(), retirement: parseTasksFromYaml(shard(), SHARD)[0]!.retirement, landed, prompts, questions, verdict: rows.find((row) => row.step === REDESIGN_JUDGED_STEP) };
}

test("W1-T20150 a task filed for a step that is no fault is withdrawn without asking a person", async (t) => {
  const w = await pass(t);
  assert.equal(w.retirement, "withdrawn");
  assert.deepEqual(w.questions, []);
  assert.match(w.landed[0]!.body, /changed only its own test, and a second check agrees: A conflicting revert is refused by design\./);
  assert.match(w.shard, /judged_at: "2026-12-29/, "the scout reads this date to leave the step alone for its window");
  assert.match(w.shard, /# redesign Architect: The rows record reverts refused on purpose\. A second check agrees: A conflicting revert is refused by design\./);
});

test("W1-T20150 an older record that names its step only in its origin is withdrawn too", async (t) => {
  const older = unruled({}).replace(/^  ledger_evidence: .*\n/m, "");
  const text = record().replace(/^  ledger_evidence: .*\n/m, "").replace(/pin: .*/, `pin: "${taskRulingPin(parseTasksFromYaml(older, SHARD)[0]!)}"`);
  assert.equal((await pass(t, { text })).retirement, "withdrawn");
});

test("W1-T20150 both models read the code and the rows, and the second is not told a retirement is proposed", async (t) => {
  const { prompts } = await pass(t);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.ok(prompt.includes(INTENT), "the code around the step");
    assert.match(prompt, /2 row\(s\) of this kind, the newest 2:\n.*commit 1 did not apply cleanly.*\n.*commit 0 did not apply cleanly/);
  }
  assert.match(prompts[0]!, /FILED FROM A LOG COUNT/);
  assert.doesNotMatch(prompts[1]!, /retire|withdraw|W1-T100|reverts refused on purpose/i);
});

const SECOND_CHECK: Record<string, [object, RegExp]> = {
  "calls it a defect": [{ ...EXPECTED, verdict: "defect" }, /the second check answered defect: A conflicting revert/],
  "is unsure": [{ ...EXPECTED, verdict: "unsure" }, /the second check answered unsure/],
  "quotes text that is in neither the code nor the rows": [{ ...EXPECTED, quote: "this revert may be refused at any time" }, /quote is not in the code or the rows/],
  "quotes only a word": [{ ...EXPECTED, quote: "revert" }, /quote is not in the code or the rows/],
};
for (const [why, [second, reason]] of Object.entries(SECOND_CHECK)) {
  test(`W1-T20150 the redesign step asks a person when the second check ${why}`, async (t) => {
    const w = await pass(t, { second });
    assert.deepEqual([w.retirement, w.landed, w.questions], [undefined, [], [ID]]);
    assert.equal(w.verdict?.outcome, "refused");
    assert.match(String(w.verdict?.reason), reason);
  });
}

const NOT_ASKED: Record<string, Case> = {
  "its build changed a source file": { changed: [TEST, SOURCE] },
  "its build changed a test the task does not declare": { changed: [TEST, "test/other.test.ts"] },
  "its record changed after the build": { builtFrom: record({ claim: `${STEP} stops recurring in one place` }) },
  "a person filed it": { text: record({ origin: "operator-session#1" }) },
  "a person released it": { text: record({ ruling: "operator" }) },
  "it is an investigation": { text: record({ claim: `the code that writes ${STEP} is located and named` }) },
  "no code on main names the step": { source: "export {};\n" },
  "its rows stopped": { rows: 0 },
};
for (const [why, given] of Object.entries(NOT_ASKED)) {
  test(`W1-T20150 the second check is not asked, and a person is, when ${why}`, async (t) => {
    const w = await pass(t, given);
    assert.equal(w.prompts.length, 1);
    assert.doesNotMatch(w.prompts[0]!, /FILED FROM A LOG COUNT/);
    assert.deepEqual([w.retirement, w.landed, w.questions], [undefined, [], [ID]]);
    assert.equal(w.verdict?.reason, UNCONFIRMED);
  });
}

test("W1-T20150 a retirement as finished work is not confirmed by the second check", async (t) => {
  const w = await pass(t, { architect: { ...RETIRE, retirement: "closed" } });
  assert.deepEqual([w.prompts.length, w.retirement, w.verdict?.reason], [1, undefined, UNCONFIRMED]);
});

test("W1-T20150 an unreadable answer from the second check never agrees", () => {
  const evidence = { step: STEP, branch: "b", headSha: "c", writers: WRITER, rows: "" };
  for (const answer of ["", "SYMPTOM: expected", "SYMPTOM: null", 'SYMPTOM: {"verdict":"expected"}']) {
    assert.ok("refused" in parseExpectedSymptom(answer, evidence), JSON.stringify(answer));
  }
});

test("W1-T20150 the rows shown hold one of every kind before a second of any, and say what they leave out", () => {
  const row = (i: number, reason: string) => ({ ts: `2026-12-29T00:00:${String(i).padStart(2, "0")}Z`, reason });
  const words = ["ash", "birch", "cedar", "elm", "fir", "gum", "hazel", "ivy", "juniper", "kapok", "larch", "maple", "nutmeg"];
  const common = Array.from({ length: 20 }, (_, i) => row(i, `limit ${i} reached`));
  const two = symptomRowKinds([...common, row(1, "crashed")]);
  assert.match(two, /^20 row\(s\) of this kind, the newest 11:\n.*limit 19 reached/);
  assert.match(two, /1 row\(s\) of this kind, the newest 1:\n.*crashed/);
  assert.match(symptomRowKinds(words.map((word, i) => row(i, word))), /1 more kind\(s\) of row are not shown\.$/);
});

test("W1-T20150 an archive that can't be read is an error, not fewer rows", async (t) => {
  const { root } = await pass(t);
  writeFileSync(join(root, "state/ledger.2026-12-29T10-00-00-000Z.ndjson.gz"), "not gzip");
  await assert.rejects(readSymptomRows(join(root, "state"), { steps: [STEP] }), /incomplete ledger union: .*2026-12-29T10/);
});

test("W1-T20150 an unreadable main is an error, not a step that no code names", async (t) => {
  const { root } = await pass(t);
  await assert.rejects(symptomWriters(root, "refs/heads/absent", STEP, []), /absent/);
});
