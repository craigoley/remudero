import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Clock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import type { PlanInventory } from "#src/lib/plan-gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { refusalHoldRecordChanged, refusalPointerAsRefused } from "#src/lib/refusal-amendment.js";
import {
  applyRedesignRetirement, buildRedesignSources, redesignCandidates, redesignGardenSpec, redesignInventory, REDESIGN_JUDGED_STEP,
  REDESIGN_MARKER_RE, type RedesignSources,
} from "#src/lib/redesign-gardener.js";

// W1-T13398: a held task with no open pull request that the Architect could not amend or retire used to be ledgered
// and then waited on a person nobody asked. It now gets one question; an unreadable answer is asked again once.

const NOW = Date.parse("2026-12-12T03:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ID = "W1-T13398";
const REL = `plan/tasks.d/${ID}-example.yaml`;
const HOLD = "this task is held from dispatch until its record changes; an Architect must make the change above";
const EVIDENCE = "The declared renderer cannot enforce report publication.";
const HEAD = "f4a25ce82040a489db41686f92b9c233cc6eaf94";
type Row = Record<string, unknown>;

// The pointer exactly as insertRefusalAmendment writes it: each comment line carries `# ` and the line's own two spaces.
const SHARD = [
  `- id: ${ID}`, "  title: example", "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: human", "  risk: low",
  "  priority: 1.3",
  `  # refusal-amendment (${ID}, run DAEMON-1@f4a25ce, 2026-12-11T11:03:31.670Z): the worker refused criterion 1 [outside-declared-files] — proposed widen-files`,
  `  #   worker evidence: ${EVIDENCE}`,
  `  #   ${HOLD}`,
  "  status: queued", "  attempts: 0",
  "  files:", "    - src/lib/example.ts",
  "  acceptance:", "    - claim: the example holds", '      proof: "unit test: the example holds"',
  "",
].join("\n");

const grill = `REDESIGN: ${JSON.stringify({ verdict: "grill", reason: "the claim needs an operator-only instrument" })}`;
const amend = (files: string[]) => `REDESIGN: ${JSON.stringify({
  verdict: "amend", reason: "the fix needs its own suite", files_add: files, proofs: [], amendment: "Build it in the suite.",
})}`;
const heldRow = (atMs: number): Row => ({
  step: "sweep.disposed", pr_number: 15404, task_id: ID, head_sha: HEAD, disposition: "refused-escalate", ts: iso(atMs),
  reason: "fix needs design at this exact head (round R:1:1) — the declared renderer cannot enforce report publication",
});

function world(t: { after: (fn: () => void) => void }, opts: { rows?: Row[]; answers: string[]; port?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-redesign-ask-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "src", "lib", "example.ts"), "export {};\n");
  writeFileSync(join(root, REL), SHARD);
  const rows: Row[] = [...(opts.rows ?? [])];
  const prompts: string[] = [];
  const asked: Escalation[] = [];
  const answers = [...opts.answers];
  const landed: Array<{ paths: string[]; title: string; body: string }> = [];
  const clock: Clock = { now: () => NOW, date: () => new Date(NOW), iso: () => iso(NOW) };
  const plan = (): PlanInventory => {
    const tasks = parseTasksFromYaml(readFileSync(join(root, REL), "utf8"), REL);
    return { open: tasks, all: tasks, shards: new Map([[ID, REL]]) };
  };
  const sources: Partial<RedesignSources> = {
    clock, plan,
    readShard: (rel) => readFileSync(join(root, rel), "utf8"),
    ledger: (steps, since) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
    pathKind: (rel) => { const st = statSync(join(root, rel), { throwIfNoEntry: false }); return st === undefined ? "none" : st.isFile() ? "file" : "dir"; },
    judgeText: async (prompt) => { prompts.push(prompt); return answers.shift() ?? grill; },
    settled: () => new Set(),
  };
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, clock, seed: 1,
    log: (step, extra = {}) => { rows.push({ task_id: "DAEMON", ...extra, step, ts: iso(NOW) }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: (p) => { landed.push(p); return "https://example.test/pull/901"; }, dispose: () => {} }),
    ...(opts.port === false ? {} : { escalate: (e: Escalation) => { asked.push(e); return `https://example.test/issues/${asked.length}`; } }),
  };
  /** One pass of the lane's inventory: what asks the Architect, and what the operator is asked. */
  const pass = () => redesignInventory(buildRedesignSources(deps, sources), deps);
  const judged = () => rows.filter((r) => r.step === REDESIGN_JUDGED_STEP);
  return { root, rows, prompts, asked, landed, sources, deps, pass, judged, read: () => readFileSync(join(root, REL), "utf8") };
}

test("W1-T13398 criterion 1: a grill on a held task with no open pull request opens one question, once", async (t) => {
  const w = world(t, { answers: [grill] });
  const [candidate] = redesignCandidates(buildRedesignSources(w.deps, w.sources));
  assert.ok(candidate, "the aged pointer is the Architect's");
  await w.pass();

  assert.equal(w.asked.length, 1);
  const question = w.asked[0]!;
  assert.equal(question.taskId, ID);
  assert.match(question.detail, /the claim needs an operator-only instrument/, "the Architect's reason");
  assert.ok(question.detail.includes(EVIDENCE), "the worker's pointer");
  assert.ok(question.detail.includes(candidate.signature), "keyed by the evidence signature");
  assert.ok(question.options.length >= 2 && question.options.some((o) => o.label === question.recommendation));
  const [row] = w.judged();
  assert.equal(row?.outcome, "grill");
  assert.equal(row?.signature, candidate.signature);
  assert.equal(row?.issue_url, "https://example.test/issues/1", "the judged row records the question's url");

  // The same evidence on a later pass: neither the Architect nor the operator is asked again.
  const later = await w.pass();
  assert.equal(later.candidates, 0);
  assert.equal(w.prompts.length, 1);
  assert.equal(w.asked.length, 1);

  // With no port wired the outcome is ledgered only, as before.
  const quiet = world(t, { answers: [grill], port: false });
  await quiet.pass();
  assert.equal(quiet.judged()[0]?.outcome, "grill");
  assert.equal("issue_url" in quiet.judged()[0]!, false);
});

test("W1-T13398 criterion 1: an amendment the code refuses opens one question carrying the code's refusal", async (t) => {
  const bad = amend([".github/workflows/ci.yml"]);
  const w = world(t, { answers: [bad, bad] });
  await w.pass();

  assert.equal(w.asked.length, 1);
  assert.match(w.asked[0]!.detail, /operator-only grant/, "the code's refusal");
  assert.match(w.asked[0]!.detail, /the fix needs its own suite/, "the Architect's own reason for the refused draft");
  assert.ok(w.asked[0]!.detail.includes(EVIDENCE));
  assert.equal(w.judged()[0]?.outcome, "refused");
  assert.equal(typeof w.judged()[0]?.issue_url, "string");
  await w.pass();
  assert.equal(w.asked.length, 1);

  // A question that fails to open is ledgered with its reason: the pass goes on and the Architect is not asked twice.
  const broken = world(t, { answers: [grill] });
  broken.deps.escalate = () => { throw new Error("the issue tracker is down"); };
  await broken.pass();
  assert.equal(broken.judged()[0]?.question_failed, "the issue tracker is down");
  assert.equal(broken.judged()[0]?.retryable, undefined);
  await broken.pass();
  assert.equal(broken.prompts.length, 1);
});

test("W1-T13398 criterion 2: an unparseable answer is asked again, and a second one takes the question path", async (t) => {
  const w = world(t, { answers: ["no verdict here", "REDESIGN: {not json"] });
  await w.pass();

  assert.equal(w.judged()[0]?.outcome, "unparseable");
  assert.equal(w.judged()[0]?.retryable, true, "the first unreadable answer settles nothing");
  assert.equal(w.asked.length, 0);

  await w.pass();
  assert.equal(w.prompts.length, 2, "the same evidence is put to the Architect again");
  assert.equal(w.asked.length, 1, "the second unreadable answer is asked of the operator");
  assert.equal(w.asked[0]!.taskId, ID);
  assert.match(w.asked[0]!.detail, /unparseable/);
  assert.ok(w.asked[0]!.detail.includes(EVIDENCE));
  assert.equal(w.judged()[1]?.retryable, undefined);
  assert.equal(w.judged()[1]?.issue_url, "https://example.test/issues/1");

  await w.pass();
  assert.equal(w.prompts.length, 2, "nothing is asked without bound");
  assert.equal(w.asked.length, 1);
});

test("W1-T13398 criterion 3: a landed amendment or retirement rewrites the pointer's hold line", async (t) => {
  const w = world(t, { answers: [amend(["test/example.test.ts"])] });
  await runGardenAsync(redesignGardenSpec(w.deps, w.sources), w.deps);
  assert.equal(w.landed.length, 1, JSON.stringify(w.rows));

  const after = w.read();
  const marker = after.split("\n").map((line) => REDESIGN_MARKER_RE.exec(line)).find((m) => m !== null);
  assert.ok(marker);
  assert.ok(!after.includes("held from dispatch until its record changes"), "no line says the record has not changed");
  assert.match(after, new RegExp(`^  #   this task's record changed on 2026-12-12 under redesign signature ${marker[1]}; `, "m"));
  assert.ok(after.includes(`worker evidence: ${EVIDENCE}`), "the rest of the pointer is the worker's, untouched");
  assert.deepEqual(parseTasksFromYaml(after, REL)[0]!.files, ["src/lib/example.ts", "test/example.test.ts"]);

  // The rewrite is the record's change, never new evidence: the signature the Architect answered is unchanged.
  const pointer = (text: string) => /^ {2}# refusal-amendment \(.*(?:\n {2}# {3}.*)*/m.exec(text)![0];
  assert.equal(refusalPointerAsRefused(pointer(after)), pointer(SHARD));
  assert.equal(redesignCandidates(buildRedesignSources(w.deps, w.sources)).length, 0);

  // A retirement rewrites it in the same edit.
  const retired = applyRedesignRetirement(SHARD, REL, { retirement: "closed", reason: "main has it" }, "0123456789abcdef", "2026-12-12");
  assert.ok("text" in retired);
  assert.ok(!retired.text.includes("held from dispatch until its record changes"));
  assert.ok(retired.text.includes("record changed on 2026-12-12 under redesign signature 0123456789abcdef"));
  assert.equal(parseTasksFromYaml(retired.text, REL)[0]!.retirement, "closed");

  // The new-path scope pointer's shorter hold line is rewritten too; a shard without one is returned as it was.
  const scope = ["  # refusal-amendment (W1-T1, run r, 2026-12-11T00:00:00.000Z): new-path scope refusal", "  # this task is held from dispatch until its record changes"].join("\n");
  assert.ok(!refusalHoldRecordChanged(scope, "0123456789abcdef", "2026-12-12").includes("held from dispatch"));
  assert.equal(refusalHoldRecordChanged("  status: queued\n", "0123456789abcdef", "2026-12-12"), "  status: queued\n");
});

test("W1-T13398 criterion 4: a-held-pull-request-stays-on-its-ladder, asked no question and graded once", async (t) => {
  // invariant:a-held-pull-request-stays-on-its-ladder
  const w = world(t, { answers: [grill], rows: [heldRow(NOW - 3 * 60 * MIN), heldRow(NOW - 5 * MIN)] });
  const [candidate] = redesignCandidates(buildRedesignSources(w.deps, w.sources));
  assert.deepEqual(candidate?.heldHeads, [HEAD]);
  await w.pass();

  assert.deepEqual(w.asked, [], "a held open pull request is the SLO ladder's, not this lane's question");
  const [row] = w.judged();
  assert.equal(row?.outcome, "grill");
  assert.deepEqual(row?.held_heads, [HEAD], "the sweep still reads the grill at the held head");
  assert.equal("issue_url" in row!, false);

  // A grill is still never put to the Architect a second time for the same evidence.
  await w.pass();
  assert.equal(w.prompts.length, 1);
  assert.deepEqual(w.asked, []);

  // An unreadable answer for a held pull request is asked again once, settles on the second, and opens no question.
  const unread = world(t, { answers: ["?", "?"], rows: [heldRow(NOW - 3 * 60 * MIN), heldRow(NOW - 5 * MIN)] });
  await unread.pass();
  await unread.pass();
  await unread.pass();
  assert.equal(unread.prompts.length, 2);
  assert.deepEqual(unread.asked, []);
});
