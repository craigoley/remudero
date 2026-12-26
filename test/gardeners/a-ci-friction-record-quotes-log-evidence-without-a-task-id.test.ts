import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import {
  CI_FAILURE_EXCERPT_CAP,
  ciFailureLedgerEntry,
  ciFrictionRecordVerdict,
  ciFrictionRoundsFromLedger,
  ciFrictionShardYaml,
  priceCiFrictionCauses,
  remedyRoundsOf,
  type CiFrictionDraft,
} from "#src/lib/ci-friction-gardener.js";
import { ciFrictionRemedyRationale, ciFrictionRungOrigin, type CiFrictionRemedyTask } from "#src/lib/ci-friction-remedy.js";
import { assertionDropRefusal, droppedAssertions } from "#src/lib/fix-round-assertion-drop.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Cited = Map<string, Array<{ file: string; line: number }>>;
// The task-id existence check itself (an untyped .mjs), loaded from the repository root as the gate runs it.
const { evaluateIds, loadBaseline, scanCitedIds, scanDeclaredPlanIds } = (await import(
  pathToFileURL(join(REPO_ROOT, "scripts", "task-id-existence-check.mjs")).href)) as {
  scanCitedIds: (dirs: string[], cwd: string) => Cited;
  scanDeclaredPlanIds: (cwd: string) => Set<string>;
  loadBaseline: (path: string) => Map<string, string>;
  evaluateIds: (cited: Cited, declared: Set<string>, reservation: { reachable: boolean; ids: Set<string> },
    baseline: Map<string, string>) => Array<{ id: string; status: string }>;
};

// The ids a failing CI run printed are built at run time: the task-id existence census reads this tree, and a
// literal unreserved id here would be the very defect this suite measures. FIXTURE is the TASK_ID fixture of
// test/a-refused-pr-open-names-its-branch.test.ts; PR_RUN is the id-shaped run of the PR whose round quoted it.
const FIXTURE = "W1-T" + String(99) + "0071";
const PR_RUN = "W1-T" + String(16) + "120" + "-1796436000000";
// A real reserved id the failing suite titles carry: quoted from a log it is data, not a citation, all the same.
const TITLE_ID = "W1-T15815";
// The drafted record's own id (reserved) and the ids the gardener's own text cites, both declared in plan/.
const OWN = "W1-T16787";
const GARDENER = "W1-T4435";
const PRIOR = "W1-T9057";
const PLACEHOLDER = "W1-T<n>";
const KEY = "fix_refusal:fix-round-assertion-drop";
const PR_URL = "https://github.com/craigoley/remudero/pull/21736";
const SUITE = "test/a-refused-pr-open-names-its-branch.test.ts";
const OWNER = {
  files: ["src/lib/fix-round-assertion-drop.ts"],
  why: ['src/lib/fix-round-assertion-drop.ts: names "fix-round-assertion-drop" (3 line(s))'],
};

/** The ledger rows the failing suite printed: a run.start row of its fixture task, as the doesNotMatch error quotes them. */
const printedRows = () => JSON.stringify([
  { ts: "2026-12-05T03:17:30.964Z", host: "runnervm5g69j", actor_pid: 31627, run_id: `${FIXTURE}-1796440650950`, task_id: FIXTURE,
    step: "run.start", lane: "run-task", repo: "remudero", type: "implement", attempt: 1 },
  { ts: "2026-12-05T03:17:31.102Z", host: "runnervm5g69j", actor_pid: 31627, run_id: `${FIXTURE}-1796440650950`, task_id: FIXTURE,
    step: "run.papercut", tool: "git" },
]);

/** The excerpt the host's fix.dispatch row of PR #21736's round recorded (2026-12-05T04:25Z), capped as the row keeps it. */
const HOST_EXCERPT = [
  "error: |-",
  "    The input was expected to not match the regular expression /you've hit your usage limit|03:17/. Input:",
  "",
  `    '${printedRows()}'`,
].join("\n").slice(0, CI_FAILURE_EXCERPT_CAP);

/** A node --test TAP log of that failure, for the writer (ciFailureLedgerEntry) to read titles and an excerpt from. */
const TAP_LOG = [
  "2026-12-05T03:17:29.001Z TAP version 13",
  `2026-12-05T03:17:29.002Z # Subtest: ${TITLE_ID}: a tool quota in a papercut does not shut the worker usage window`,
  `2026-12-05T03:17:31.500Z not ok 4 - ${TITLE_ID}: a tool quota in a papercut does not shut the worker usage window`,
  "2026-12-05T03:17:31.500Z   ---",
  "2026-12-05T03:17:31.500Z   duration_ms: 812.5",
  "2026-12-05T03:17:31.500Z   type: 'test'",
  `2026-12-05T03:17:31.500Z   location: '/home/runner/work/remudero/remudero/${SUITE}:269:1'`,
  "2026-12-05T03:17:31.500Z   failureType: 'testCodeFailure'",
  "2026-12-05T03:17:31.500Z   error: |-",
  "2026-12-05T03:17:31.500Z     The input was expected to not match the regular expression /you've hit your usage limit|03:17/. Input:",
  "2026-12-05T03:17:31.500Z     ",
  `2026-12-05T03:17:31.500Z     '${printedRows()}'`,
  "2026-12-05T03:17:31.500Z   code: 'ERR_ASSERTION'",
  "2026-12-05T03:17:31.500Z   ...",
  "2026-12-05T03:17:40.000Z # fail 1",
].join("\n");

/** The refusal the fix lane wrote for the round, through its own writer: the held assertion names the fixture id. */
const refusalReason = (held: string) => assertionDropRefusal(droppedAssertions([{ path: SUITE, start: held, main: held, after: "" }]))!;

/** One PR's round, as the ledger holds it: pr.opened, the fix.dispatch row, then the fix lane's refusal of its commit. */
function roundRecords(ciFailure: Record<string, unknown>, reason: string): LedgerRecord[] {
  return [
    { step: "pr.opened", run_id: PR_RUN, task_id: PR_RUN.split("-").slice(0, 2).join("-"), pr_url: PR_URL, ts: "2026-12-05T03:10:00.000Z" },
    { step: "fix.dispatch", run_id: PR_RUN, round: 1, mode: "ci-log", head_sha: "a".repeat(40), ts: "2026-12-05T04:25:07.000Z", ci_failures: [ciFailure] },
    { step: "fix.commit_refused", run_id: PR_RUN, round: 1, mode: "ci-log", site: "rung.fix", head_sha: "a".repeat(40), reason, ts: "2026-12-05T04:41:52.000Z" },
  ] as unknown as LedgerRecord[];
}

test("W1-T18878 criterion 1: a failing check's ledger entry names the job it failed in", () => {
  const failure = { name: "coverage-shard (3/8)", logTail: TAP_LOG, tailSource: "log", jobId: "12345678901" };
  assert.equal(ciFailureLedgerEntry(failure).job_id, failure.jobId);
});

test("W1-T18878 criterion 2: a priced round carries the job ids and PR URL its dispatch row ledgered", () => {
  const [opened, dispatch] = roundRecords({ check: "coverage-shard (3/8)", job_id: "12345678901" }, KEY);
  const [runRound] = ciFrictionRoundsFromLedger([opened!, dispatch!]);
  assert.deepEqual(runRound?.jobIds, ["12345678901"]);
  assert.equal(runRound?.auditPrUrl, PR_URL);

  const otherUrl = "https://github.com/craigoley/remudero/pull/21737";
  const sweepRound = { ...dispatch!, run_id: "DAEMON-ci-friction", elapsed_ms: 60_000, pr_url: otherUrl, head_sha: "b".repeat(40),
    ci_failures: [{ check: "coverage-shard (7/8)", job_id: "12345678902" }, { check: "ci-gate", job_id: "legacy" }] };
  const fromBoth = ciFrictionRoundsFromLedger([opened!, dispatch!, sweepRound]);
  const split = fromBoth.filter(round => round.pr === 21737);
  assert.equal(split.length, 2);
  for (const round of split) {
    assert.deepEqual(round.jobIds, ["12345678902"]);
    assert.equal(round.auditPrUrl, otherUrl);
  }
});

test("W1-T18878 criterion 3: a failing check that names no job ledgers the same keys as before", () => {
  const entry = ciFailureLedgerEntry({ name: "ci-gate", logTail: "" });
  assert.deepEqual(entry, { check: "ci-gate", signature: null, tests: [], excerpt: null, tail_source: null });
  assert.equal(Object.hasOwn(entry, "job_id"), false);
});

test("W1-T18878 criterion 4: a round's enumerable shape is unchanged by its job ids and PR URL", () => {
  const [historical] = ciFrictionRoundsFromLedger(roundRecords({ check: "coverage" }, KEY));
  const [identified] = ciFrictionRoundsFromLedger(roundRecords({ check: "coverage", job_id: "12345678901" }, KEY));
  assert.ok(historical && identified);
  assert.equal(historical.jobIds, undefined);
  assert.equal(Object.prototype.propertyIsEnumerable.call(identified, "jobIds"), false);
  assert.equal(Object.prototype.propertyIsEnumerable.call(identified, "auditPrUrl"), false);
  assert.deepEqual(identified, historical);
  assert.equal(JSON.stringify(identified), JSON.stringify(historical));
});

function draftOf(records: readonly LedgerRecord[], rung = 1, prior?: CiFrictionDraft["prior"]): CiFrictionDraft {
  const rounds = ciFrictionRoundsFromLedger(records);
  const price = priceCiFrictionCauses(rounds).find((p) => p.cause.kind === "fix_refusal");
  assert.ok(price, "the refused round prices as a fix_refusal cause");
  return { price, rung, owner: OWNER, rounds: remedyRoundsOf(rounds), ...(prior ? { prior } : {}) };
}

/** The drafted shard where a landing would put it, with the ids the task-id existence check's own extractor reads
 *  from it and the ids it declares. */
function landed(t: TestContext, text: string): { cited: Cited; declared: Set<string> } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16787-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.d", `${OWN}-ci-friction-remedy.yaml`), text);
  return { cited: scanCitedIds(["plan"], root), declared: scanDeclaredPlanIds(root) };
}
const citedIds = (t: TestContext, text: string) => landed(t, text).cited;

type Shard = { id: string; title: string; origin: string; files: string[]; acceptance: unknown; note: string; rationale: string };
const shardOf = (text: string) => (parse(text) as Shard[])[0]!;
const recentRounds = (rationale: string) => {
  const lines = rationale.split("\n");
  const from = lines.indexOf("RECENT ROUNDS (newest first):");
  const to = lines.findIndex((l, i) => i > from && l === "");
  assert.ok(from >= 0 && to > from, "the rationale carries its RECENT ROUNDS block");
  return { quoted: lines.slice(from + 1, to), own: [...lines.slice(0, from + 1), ...lines.slice(to)] };
};

test("W1-T16787 criterion 1: a drafted shard writes every task id its round's detail, failing titles and excerpt quote as W1-T<n>, and the existence check passes", (t) => {
  const entry = ciFailureLedgerEntry({ name: "coverage-shard (3/8)", logTail: TAP_LOG, tailSource: "log" });
  // The writer's own output carries the ids: the titles name one, and the excerpt opens at the failure naming it
  // (its 600-character cap ends before the printed rows; criterion 2 quotes the excerpt the host recorded with them).
  assert.ok(entry.tests.some((title) => title.includes(TITLE_ID)), "the failing title quotes a task id");
  assert.ok(entry.excerpt?.includes(`not ok 4 - ${TITLE_ID}: `), "the excerpt quotes a task id");
  const reason = refusalReason(`assert.equal(rows[0]!.task_id, "${FIXTURE}");`);
  assert.ok(reason.includes(FIXTURE), "the refusal detail quotes the fixture id");

  const text = ciFrictionShardYaml(draftOf(roundRecords(entry, reason)), OWN);
  const { quoted } = recentRounds(shardOf(text).rationale);
  // Each quoted surface keeps its evidence, with the id in the placeholder form the check documents as safe.
  assert.ok(quoted.some((l) => l.startsWith(`- PR #21736 (${PR_URL}) at `) && l.includes(`"${PLACEHOLDER}")`)), "the detail line");
  assert.ok(quoted.some((l) => l.startsWith("    failing tests: ") && l.includes(`${PLACEHOLDER}: a tool quota in a papercut`)), "the failing tests line");
  assert.ok(quoted.includes(`      | not ok 4 - ${PLACEHOLDER}: a tool quota in a papercut does not shut the worker usage window`), "the excerpt lines");

  // The check's own extractor and decision layer, over the shard where a landing would put it.
  const { cited, declared: shardDeclares } = landed(t, text);
  assert.ok(cited.has(OWN) && shardDeclares.has(OWN), "positive control: the extractor reads the shard's own id");
  for (const quotedId of [FIXTURE, TITLE_ID]) assert.ok(!cited.has(quotedId), `${quotedId} is not cited by the drafted shard`);
  // Nothing is reserved: every id the shard cites must resolve to a record, its own or one in plan/.
  const declared = new Set([...scanDeclaredPlanIds(REPO_ROOT), ...shardDeclares]);
  const verdicts = evaluateIds(cited, declared, { reachable: true, ids: new Set<string>() },
    loadBaseline(join(REPO_ROOT, "scripts", "task-id-existence-baseline.json")));
  assert.deepEqual(verdicts.filter((v) => v.status === "failed").map((v) => v.id), [],
    "the task-id existence check passes on the drafted shard");
  assert.ok(ciFrictionRecordVerdict(text, "drafted").ok, "the shard still passes the machine-shard lint");
});

test("W1-T16787 criterion 2: the round that blocked the fix-round-assertion-drop remedy drafts a shard citing only its own id and the gardener's", (t) => {
  // PR #21736's round exactly as the host ledger holds it: the excerpt its fix.dispatch row recorded, and the refusal.
  const hostFailure = { check: "coverage-shard (3/8)", signature: SUITE, tests: [`${TITLE_ID}: a tool quota in a papercut does not shut the worker usage window`],
    excerpt: HOST_EXCERPT, tail_source: "log" };
  const reason = refusalReason("assert.doesNotMatch(JSON.stringify(ordinary.rows), /you've hit your usage limit|03:17/);");
  const draft = draftOf(roundRecords(hostFailure, reason));
  assert.equal(draft.rounds[0]?.causeKey, KEY);
  const text = ciFrictionShardYaml(draft, OWN);

  // The gardener's own text, drafted for the same cause with no round to quote, cites exactly these ids.
  const ownText = ciFrictionShardYaml({ ...draft, rounds: [] }, OWN);
  const expected = [...citedIds(t, ownText).keys()].sort();
  assert.ok(expected.includes(OWN) && expected.includes(GARDENER), "positive control: the gardener's own text cites its ids");
  assert.deepEqual([...citedIds(t, text).keys()].sort(), expected, "the drafted shard cites no id its round quoted");

  // The evidence is still there: the PR link, the printed run.start row, and the assertion the round dropped.
  const rationale = shardOf(text).rationale;
  assert.match(rationale, /PR #21736 \(https:\/\/github\.com\/craigoley\/remudero\/pull\/21736\) at 2026-12-05T04:25:07\.000Z: fix-round-assertion-drop: /);
  assert.ok(rationale.includes(`"task_id":"${PLACEHOLDER}","step":"run.start"`), "the excerpt keeps the printed row");
  assert.ok(!rationale.includes(FIXTURE));
});

test("W1-T16787 criterion 3: the shard's own text is unchanged and a quoted line holding no task id is quoted verbatim", () => {
  const prior: CiFrictionDraft["prior"] = {
    task: { id: PRIOR, origin: ciFrictionRungOrigin(KEY, 1), status: "merged", retired: false, files: ["src/lib/ci-friction-gardener.ts"],
      mergedAt: "2026-11-01T00:00:00.000Z" } satisfies CiFrictionRemedyTask,
  };
  const hostFailure = { check: "coverage-shard (3/8)", signature: SUITE, tests: [`${TITLE_ID}: a tool quota in a papercut does not shut the worker usage window`],
    excerpt: HOST_EXCERPT, tail_source: "log" };
  const quoting = draftOf(roundRecords(hostFailure, refusalReason(`assert.equal(rows[0]!.task_id, "${FIXTURE}");`)), 2, prior);
  // The same cause and owner, its round quoting nothing id-shaped (W1-T9057's evidence shape).
  const plainLog = ["not ok 1 - the first failing title", "  AssertionError: expected 1 to equal 2", "# fail 1"].join("\n");
  const plain = draftOf(roundRecords({ check: "coverage-shard (3/8)", signature: SUITE, tests: ["the first failing title"], excerpt: plainLog, tail_source: "log" },
    refusalReason("assert.equal(actual, 2);")), 2, prior);
  const shard = shardOf(ciFrictionShardYaml(quoting, OWN));
  const control = shardOf(ciFrictionShardYaml(plain, OWN));

  // id, title, origin, files, acceptance and note do not depend on what a round quoted, and keep their own ids.
  for (const field of ["id", "title", "origin", "files", "acceptance", "note"] as const) assert.deepEqual(shard[field], control[field], field);
  assert.equal(shard.id, OWN);
  assert.equal(shard.origin, ciFrictionRungOrigin(KEY, 2));
  assert.ok(JSON.stringify(shard.acceptance).includes(OWN), "the acceptance proofs name the shard's own id");
  assert.ok(shard.note.includes(GARDENER), "the note cites the gardener");

  // Every line outside the quoted block is the remedy rationale's own text, byte for byte, citations included.
  const own = ciFrictionRemedyRationale({ key: KEY, minutes: quoting.price.minutes, rounds: quoting.price.rounds, prs: quoting.price.prs,
    owner: OWNER, evidence: [], prior });
  const ownSplit = (() => {
    const from = own.indexOf("RECENT ROUNDS (newest first):");
    const to = own.findIndex((l, i) => i > from && l === "");
    return [...own.slice(0, from + 1), ...own.slice(to)];
  })();
  assert.ok(ownSplit.some((l) => l.startsWith(`WHAT THE LAST RUNG TRIED: ${PRIOR} `)), "positive control: the own text cites the prior rung");
  const { own: shardOwn, quoted } = recentRounds(shard.rationale);
  assert.deepEqual(shardOwn.slice(0, ownSplit.length), ownSplit);
  assert.deepEqual(shardOwn, recentRounds(control.rationale).own, "the regression lines after it are the same too");

  // A quoted line that holds no task id is the line as the log had it.
  for (const line of HOST_EXCERPT.split("\n").slice(0, 2)) assert.ok(quoted.includes(`      | ${line}`), `quoted verbatim: ${line}`);
  const plainQuoted = recentRounds(control.rationale).quoted;
  assert.ok(plainQuoted.includes("    failing tests: the first failing title"));
  for (const line of plainLog.split("\n")) assert.ok(plainQuoted.includes(`      | ${line}`), `quoted verbatim: ${line}`);
});
