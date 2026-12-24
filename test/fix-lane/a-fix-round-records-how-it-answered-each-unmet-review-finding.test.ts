/**
 * W1-T17143 — a reviewer-unmet fix round is asked how it answers each unmet criterion's finding, and one
 * fix.finding_disposition row per answer is recorded. The rows change nothing the round decides.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { anchoredFindingDispositions, anchoredFixOutcome, FINDING_EVIDENCE_MAX_CHARS } from "#src/lib/fix-outcome.js";
import { deriveFixMode, FINDING_DISPOSITION_LINES, renderFixPrompt, type FixEvidence } from "#src/lib/prompt-render.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
const TASK = "W1-T17143";
const PR = "https://github.com/acme/remudero/pull/17143";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const DOWNGRADE = "reused hosted proof PASS — NOTE: reviewer judged the proof non-responsive (semantic downgrade): ";

const verdict = (over: Partial<CriterionVerdict> = {}): CriterionVerdict => ({
  claim: "the parser refuses a torn row", proof: "grep: refuses in src/parser.ts", met: false,
  reason: `${DOWNGRADE}a torn row still parses`, proof_exec: "executed_pass", ...over,
});
const render = (evidence: FixEvidence) => renderFixPrompt({ task: { id: TASK, title: "fixture", files: ["src/parser.ts"] },
  round: 1, branch: `run-${TASK}-1`, evidence });

test("W1-T17143 criterion 1: only a reviewer-unmet round with unmet criteria asks for one disposition line per criterion", () => {
  const review = { unmetCriteria: [{ ...verdict(), criterionIndex: 2 }], summary: "one gap" };
  assert.equal(deriveFixMode({ review }), "reviewer-unmet", "control: the fixture reaches the review round");
  const prompt = render({ review });
  const block = FINDING_DISPOSITION_LINES.join("\n");
  assert.equal(prompt.split(block).length - 1, 1, "the block renders once, contiguous");
  assert.ok(prompt.indexOf(block) < prompt.indexOf("2. claim: the parser refuses a torn row"), "ahead of the findings, so before any edit");
  assert.match(block, /before you edit, check each unmet criterion's finding below against the code at this head/);
  assert.match(block, /exactly one line per unmet criterion/);
  assert.match(block, /^FINDING_DISPOSITION: criterion=<index> \| FIXED\|DISPUTED\|INTENDED \| evidence=<repo-relative path:line, or a command you ran>$/m);
  // The line the prompt teaches is the line the parser reads.
  const taught = FINDING_DISPOSITION_LINES.find((line) => line.startsWith("FINDING_DISPOSITION:"))!
    .replace("<index>", "2").replace("FIXED|DISPUTED|INTENDED", "DISPUTED").replace(/<repo.*>/, "src/parser.ts:3");
  assert.deepEqual(anchoredFindingDispositions(taught, [2]),
    { dispositions: [{ criterion: 2, disposition: "DISPUTED", evidence: "src/parser.ts:3", evidencePath: "src/parser.ts" }], invalid: 0 });

  const ciFailures = [{ name: "unit", logTail: "not ok 1 - boom" }];
  const others: [string, FixEvidence][] = [
    ["ci-log", { ciFailures }], ["ci-log", { ciFailures, review }],
    ["merge-conflict", { mergeConflict: { files: [{ path: "src/parser.ts", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs" } }],
    ["plan-gate", { planGateFindings: [{ check: "plan-lint", firstLine: "bad key" }] }],
    ["gate-fix", { actionableGateFailures: [{ reason: "add the missing trailer" }] }],
    ["proof-discrimination", { proofDiscrimination: { proofs: [{ claim: "c", proof: "grep: x in y", proofExec: "not_executable" }] } }],
    ["body-coverage", { review: { unmetCriteria: [verdict({ reason: "matched 1/3 proof keywords", proof_exec: "not_executable" })], summary: "gap" } }],
    ["reviewer-unmet", { review: { unmetCriteria: [], summary: "test theater" } }],
  ];
  for (const [mode, evidence] of others) {
    assert.equal(deriveFixMode(evidence), mode, `control: the fixture derives ${mode}`);
    const other = render(evidence);
    assert.ok(!other.includes("FINDING_DISPOSITION"), `${mode} asks for no disposition`);
    for (const line of FINDING_DISPOSITION_LINES) assert.ok(!other.includes(line), `${mode} must not carry: ${line}`);
  }
});

const ANSWERS = [
  "FINDING_DISPOSITION: criterion=1 | DISPUTED | evidence=src/parser.ts:2 — the guard already refuses a torn row",
  "FINDING_DISPOSITION: criterion=3 | FIXED | evidence=node --test test/parser.test.ts | tail -3",
];

test("W1-T17143 criterion 2: valid lines parse among prose, and every malformed line is counted, never guessed", () => {
  const report = [
    "I read the parser first. A FINDING_DISPOSITION: criterion=1 | FIXED | evidence=x in the middle of a line is prose.",
    ANSWERS[0], "Then the caller:", `  ${ANSWERS[1]}\r`, "", "FIX_OUTCOME: FIXED", "COMMIT_MESSAGE: fix(parser): refuse torn rows",
    // The transcript repeats the final message.
    ANSWERS[0],
  ].join("\n");
  assert.deepEqual(anchoredFindingDispositions(report, [1, 3]), { invalid: 0, dispositions: [
    { criterion: 1, disposition: "DISPUTED", evidence: "src/parser.ts:2 — the guard already refuses a torn row", evidencePath: "src/parser.ts" },
    { criterion: 3, disposition: "FIXED", evidence: "node --test test/parser.test.ts | tail -3" },
  ] });
  assert.deepEqual(anchoredFixOutcome(report), { kind: "FIXED" }, "the outcome line is read as before");

  const invalid = [
    "criterion=1 | DISPUTED | evidence=", "criterion=1 | DISPUTED | evidence=  ", "criterion=1 | DISPUTED | evidence=—", "criterion=1 | DISPUTED",
    "criterion=1 | WONTFIX | evidence=src/a.ts:1", "criterion=1 | disputed | evidence=src/a.ts:1", "criterion=1 | FIXED|DISPUTED | evidence=src/a.ts:1",
    "criterion=2 | DISPUTED | evidence=src/a.ts:1", "criterion=0 | DISPUTED | evidence=src/a.ts:1", "criterion=one | DISPUTED | evidence=src/a.ts:1",
    "criterion=<index> | FIXED|DISPUTED|INTENDED | evidence=<repo-relative path:line, or a command you ran>", "",
  ];
  for (const line of invalid) assert.deepEqual(anchoredFindingDispositions(`FINDING_DISPOSITION: ${line}`, [1, 3]),
    { dispositions: [], invalid: 1 }, `counted, not guessed: ${line}`);
  assert.equal(anchoredFindingDispositions(invalid.map((line) => `FINDING_DISPOSITION: ${line}`).join("\n"), [1, 3]).invalid,
    // The two empty-evidence lines trim to the same text, and an identical line counts once.
    invalid.length - 1);
  assert.deepEqual(anchoredFindingDispositions("FIX_OUTCOME: FIXED", [1]), { dispositions: [], invalid: 0 });
});

test("W1-T17143 criterion 2: only a repo-relative path:line cites a path, and evidence is redacted before it is cut", () => {
  const parse = (evidence: string) => anchoredFindingDispositions(`FINDING_DISPOSITION: criterion=1 | DISPUTED | evidence=${evidence}`, [1]).dispositions[0]!;
  for (const [evidence, path] of [["src/a.ts:12-20", "src/a.ts"], ["`src/a.ts:12`", "src/a.ts"], ["./src/a.ts:12, line two", "src/a.ts"],
    [".nvmrc:1", ".nvmrc"], ["src/a.ts:12:5", "src/a.ts"]] as const) assert.equal(parse(evidence).evidencePath, path, evidence);
  for (const evidence of ["src/a.ts", "/etc/passwd:1", "../other/a.ts:1", "src/../../a.ts:1", "node src/a.ts:1", "https://x.test/a.ts:1",
    `${"a/".repeat(130)}b.ts:1`]) assert.equal(parse(evidence).evidencePath, undefined, evidence);
  const secret = `ghp_${"a1B2".repeat(8)}`;
  const long = parse(`curl ${"x".repeat(FINDING_EVIDENCE_MAX_CHARS - 20)} ${secret} tail`).evidence;
  assert.equal(long.length, FINDING_EVIDENCE_MAX_CHARS);
  assert.ok(!long.includes("ghp_"), "a secret at the cut leaves no fragment");
});

/** Three criteria; the review met the second. The worker edits src/parser.ts, or src/caller.ts, or nothing. */
function fixture(t: TestContext, options: { text: string; edit?: string; mode?: "ci"; unreadableHead?: boolean; stillUnmet?: boolean }) {
  const repo = gitRepo({ scope: t, branch: `run-${TASK}-1` });
  const put = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  const commit = (subject: string) => { repo.git("add", "-A"); repo.git("commit", "-qm", subject); return repo.git("rev-parse", "HEAD"); };
  put("src/parser.ts", "export const parse = 1;\n// refuses\n");
  put("src/caller.ts", "export const call = 1;\n");
  put(".gitignore", "ledger*\nstate/\n");
  repo.git("update-ref", "refs/remotes/origin/main", commit("test: base"));
  put("src/parser.ts", "export const parse = 2;\n// refuses\n");
  const proposed = commit("feat: proposed parser");
  const reviewed = options.unreadableHead ? "9".repeat(40) : proposed;
  const criteria = [verdict(), verdict({ claim: "the parser keeps a whole row", met: true, reason: "met" }),
    verdict({ claim: "the caller reports a refusal", reason: `${DOWNGRADE}the caller drops it` })];
  const receipt = (criterion: number, id: string, lineage: string | undefined) => ({
    ts: "2026-12-23T22:15:12.179Z", run_id: "review-PR17143-1", task_id: TASK, step: "review.finding", lane: "review", pr_url: PR, head_sha: reviewed,
    review_decision_digest: "2".repeat(64), finding_id: id.repeat(64), ...(lineage ? { lineage_key: lineage.repeat(64) } : {}),
    criterion_index: criterion, category: "wiring", severity: "medium", mechanism: "a torn row still parses", remedy: null,
    anchor: { path: "src/parser.ts", line: 1, kind: "changed", status: "verified", evidenceDigest: "e".repeat(64) }, capture_state: "verified",
    provider: "claude", requested_model: "sonnet", served_model: "claude-sonnet-5-5",
  });
  const rows: Record<string, unknown>[] = [receipt(1, "a", "1"), receipt(3, "b", "3"), receipt(3, "c", "4"),
    { ...receipt(1, "d", "9"), head_sha: "f".repeat(40) }];
  const seeded = rows.length;
  const pushed: string[] = [];
  const review = (state: "success" | "failure"): Run["initialReview"] => ({
    state, criteria: criteria.map((c) => ({ ...c, met: c.met || state === "success" })), summary: state,
    headSha: state === "success" ? pushed[0] ?? reviewed : reviewed,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "success",
  });
  const prompts: string[] = [];
  const judged: unknown[] = [];
  const run: Run = {
    taskId: TASK, task: { id: TASK, title: "fixture", files: ["src/parser.ts", "src/caller.ts"], acceptance: criteria },
    runId: "disposition-fixture", prUrl: PR, branch: `run-${TASK}-1`, worktreePath: repo.dir, initialSessionId: "s", mount: MOUNT,
    settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir } as Config, budgetUsd: 4, strikeCap: 1, initialReview: review("failure"),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    ...(options.mode === "ci" ? { ciFailures: [{ name: "unit", logTail: "failing job" }] } : {}),
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async (args) => {
        prompts.push(args.prompt);
        if (options.edit) { put(options.edit, "export const changed = 3;\n// refuses\n"); commit("fix(parser): refuse torn rows"); }
        return { sessionId: "s", subtype: "success", costUsd: 0, numTurns: 1, text: options.text, blocks: ["I read the findings."], stderr: "",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          provider: "claude" } satisfies WorkerResult;
      },
      push: (_cwd, _branch, sha) => { pushed.push(sha!); },
      fixProgressJudge: async (input) => {
        judged.push(input);
        return input.rounds.length === 0 ? { verdict: "continue", reason: "try the review" }
          : { verdict: "escalate", loop: "fixture", reason: "the round is over" };
      },
      waitForCiGreen: async () => "green", runReview: async () => options.stillUnmet ? { ...review("failure"), headSha: pushed[0] } : review("success"), fetchPrBody: async () => "REPORT",
      fetchPrDiffFiles: async () => ["src/parser.ts"], readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readHeadShaForProvenance: () => pushed[0],
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: TASK, ...fields }), say: () => {}, account: (result) => result,
    },
  };
  return { repo, reviewed, pushed, prompts, judged, execute: () => runFixRung(run, fixCommandHost()), written: () => rows.slice(seeded),
    answers: () => rows.filter((row) => row.step === "fix.finding_disposition") };
}

const report = (lines: readonly string[]) => ["REPORT", "I checked both findings against this head.", ...lines, "",
  "FIX_OUTCOME: FIXED", "COMMIT_MESSAGE: fix(parser): refuse torn rows"].join("\n");

test("W1-T17143 criterion 3: a reviewer-unmet round writes one fix.finding_disposition row per answer", async (t) => {
  const f = fixture(t, { edit: "src/caller.ts", text: report([...ANSWERS, "FINDING_DISPOSITION: criterion=2 | DISPUTED | evidence=src/parser.ts:1",
    "FINDING_DISPOSITION: criterion=3 | INTENDED | evidence=src/absent.ts:4"]) });
  const result = await f.execute();
  assert.equal(result.outcome, "fixed", result.reason);
  assert.ok(f.prompts[0]!.includes(FINDING_DISPOSITION_LINES[0]!), "control: the round asked for the lines");
  const roundId = f.written().find((row) => row.step === "fix.dispatch")!.round_id;
  const common = { step: "fix.finding_disposition", task_id: TASK, round_id: roundId, strike: 1, pr_url: PR, head_sha: f.reviewed,
    round_head_sha: f.pushed[0], invalid_count: 1 };
  assert.deepEqual(f.answers(), [
    { ...common, criterion_index: 1, lineage_key: "1".repeat(64), disposition: "DISPUTED",
      evidence: "src/parser.ts:2 — the guard already refuses a torn row", evidence_path: "src/parser.ts", evidence_path_touched: false },
    // Two findings with different keys share criterion 3, so its answer names neither. A command cites no path.
    { ...common, criterion_index: 3, lineage_key: null, disposition: "FIXED", evidence: "node --test test/parser.test.ts | tail -3",
      evidence_path: null, evidence_path_touched: null },
    // A citation of a file that is not at the reviewed head is kept as text only.
    { ...common, criterion_index: 3, lineage_key: null, disposition: "INTENDED", evidence: "src/absent.ts:4",
      evidence_path: null, evidence_path_touched: null },
  ]);
  const edited = fixture(t, { edit: "src/parser.ts", text: report([ANSWERS[0]!]) });
  await edited.execute();
  assert.deepEqual(edited.answers().map((row) => row.evidence_path_touched), [true], "an edited citation is recorded as touched");
});

test("W1-T17143 criterion 7: invariant:fix-round-decisions-unchanged — a fix round takes the same decisions with and without the lines", async (t) => {
  // Clock readings, random call ids, and the size of the archived transcript that holds the lines themselves. An input_key
  // hashes each fixture's own commit shas, so the judge's whole input is compared instead. ledger_rows counts every row read.
  const volatile = /^(?:.*_ms|bytes|input_key|ledger_rows)$/;
  const decisions = async (lines: readonly string[], round: { edit?: string; stillUnmet?: boolean }) => {
    const f = fixture(t, { ...round, text: report(lines) });
    const result = await f.execute();
    const heads = new Map([[f.reviewed, "REVIEWED"], ...f.pushed.map((sha): [string, string] => [sha, "PUSHED"])]);
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (key, item) => volatile.test(key) ? undefined
      : typeof item === "string" ? [...heads].reduce((text, [sha, name]) => text.replaceAll(sha, name), item).replaceAll(f.repo.dir, "REPO").replace(/\b\d{13}\b/g, "EPOCH")
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME").replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "UUID") : item));
    return { answers: f.answers().length, outcome: result.outcome, reason: plain(result.reason ?? null), strikes: result.strikes, retriggers: result.retriggers,
      pushes: f.pushed.length, spawns: f.prompts.length, judged: plain(f.judged),
      rows: plain(f.written().filter((row) => row.step !== "fix.finding_disposition")) as { step: string; fix_outcome?: string }[] };
  };
  const malformed = ["FINDING_DISPOSITION: criterion=9 | NOPE | evidence="];
  // A round the next review passes, one it fails again (so the progress judge rules on it), and one that changed nothing.
  for (const round of [{ edit: "src/parser.ts" }, { edit: "src/parser.ts", stillUnmet: true }, {}]) {
    const without = await decisions([], round);
    assert.equal(without.answers, 0);
    assert.equal(without.pushes, "edit" in round ? 1 : without.pushes);
    assert.ok(without.rows.some((row) => row.step === "fix.done"), "control: the compared rows hold the round's own decision");
    if ("stillUnmet" in round) assert.ok((without.judged as unknown[]).length > 0, "control: the progress judge was asked");
    for (const lines of [ANSWERS, malformed]) {
      const { answers, ...rest } = await decisions(lines, round);
      assert.equal(answers, lines === ANSWERS ? 2 : 1, "control: this round did record its answers");
      assert.deepEqual({ answers: 0, ...rest }, without);
    }
  }
});

test("W1-T17143 criterion 3: malformed answers leave their count, a ci-log round records none, and an unreadable head is named", async (t) => {
  const bad = fixture(t, { edit: "src/parser.ts", text: report(["FINDING_DISPOSITION: criterion=9 | DISPUTED | evidence=src/parser.ts:1"]) });
  await bad.execute();
  assert.deepEqual(bad.answers().map(({ criterion_index, disposition, invalid_count }) => ({ criterion_index, disposition, invalid_count })),
    [{ criterion_index: null, disposition: null, invalid_count: 1 }]);

  const ci = fixture(t, { edit: "src/parser.ts", mode: "ci", text: report(ANSWERS) });
  await ci.execute();
  assert.equal(ci.written().find((row) => row.step === "fix.dispatch")?.mode, "ci-log", "control: the round ran in another mode");
  assert.deepEqual(ci.answers(), []);

  const unread = fixture(t, { edit: "src/parser.ts", unreadableHead: true, text: report([ANSWERS[0]!]) });
  await unread.execute();
  assert.equal(unread.answers().length, 1);
  const [row] = unread.answers();
  assert.deepEqual([row!.disposition, row!.evidence_path, row!.evidence_path_touched], ["DISPUTED", null, null]);
  assert.match(String(row!.evidence_path_error), /9{40}|not a (?:valid|tree)/i);
});
