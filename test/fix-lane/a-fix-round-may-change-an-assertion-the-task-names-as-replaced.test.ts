/**
 * W1-T17631: the assertion-drop guard (W1-T15553) admits a fix round's change to a main-held assertion only when the
 * task record's `replaces_pinned` names the file and the pinned value the change replaces.
 *
 * OBSERVED 2026-12-21 on #23016 (W1-T13977): its scope amendment says "the derived user.slice weight replaces the literal 30
 * these suites pin", yet two fix rounds were refused for changing `CPUWeight=30`. That prose sat in a YAML comment the
 * loader drops. The amendments of W1-T17049, W1-T16843 and W1-T17496 add files and keep every assertion; they declare no
 * entry, so their rounds stay refused.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import { readExpectationRewriteRefusal } from "#src/lib/ci-remedy-execution.js";
import type { Config } from "#src/lib/config.js";
import {
  assertionDropRefusal,
  assertionDropVerdict,
  droppedAssertions,
  readAssertionDropRefusal,
  replacedPinHeld,
} from "#src/lib/fix-round-assertion-drop.js";
import type { Mount } from "#src/lib/mounts.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, parseTasksFromYaml } from "#src/lib/plan.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost, harnessCommitForShellLessWorker } from "#test/helpers/run-task-test.js";

const TASK = "W1-T13977";
const CPU = "test/deploy/the-session-cpu-weight-is-set-where-it-competes-with-the-fleet.test.ts";
const OTHER = "test/hand-work-on-the-fleet-host-runs-below-the-fleet.test.ts";
const PINNED = `assert.deepEqual(directives(readFileSync(fx.cpu, "utf8")), ["[Slice]", "CPUWeight=30"]);`;
const BEFORE = [
  `import assert from "node:assert/strict";`,
  `test("the session cpu weight", () => {`,
  `  const fx = fixture();`,
  `  ${PINNED}`,
  `  assert.match(fx.readSessionDropin(), /^CPUWeight=30$/m);`,
  `});`,
  ``,
].join("\n");
/** The #23016 round: the derived weight replaces the literal 30. */
const DERIVED = BEFORE.replaceAll("CPUWeight=30", "CPUWeight=15");
const PIN = { path: CPU, value: "CPUWeight=30" };
const refusalAt = (path: string, statement: string) =>
  `fix-round-assertion-drop: the round removes or changes a main-held assertion at ${path}: "${statement}"`;

/** A repo whose main holds `files`, and a run branch the round starts on. */
function seeded(t: TestContext, kind: string, files: Record<string, string> = { [CPU]: BEFORE }) {
  const repo = gitRepo({ scope: t, kind });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const [path, text] of Object.entries(files)) put(path, text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed the pinned assertions");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  return { repo, put, base: repo.git("rev-parse", "HEAD") };
}

const RECORD = (extra: string) => [
  `- id: ${TASK}`,
  `  title: "operator ssh sessions yield cpu"`,
  `  repo: remudero`,
  `  type: implement`,
  `  files:`,
  `    - ${CPU}`,
  `  # scope amendment 2026-12-21 (core #23016): the derived user.slice weight`,
  `  # replaces the literal 30 these suites pin`,
  extra,
  ``,
].join("\n");

test("W1-T17631 criterion 1: parseTasksFromYaml carries replaces_pinned and drops an entry whose path or value is not a non-empty string", () => {
  const [task] = parseTasksFromYaml(RECORD([
    `  replaces_pinned:`,
    `    - {path: ${CPU}, value: CPUWeight=30}`,
    `    - {path: "", value: CPUWeight=30}`,
    `    - {path: ${CPU}, value: ""}`,
    `    - {path: ${CPU}, value: 30}`,
    `    - {path: ${CPU}}`,
    `    - just-a-string`,
  ].join("\n")), "W1-T13977.yaml");
  assert.deepEqual(task!.replaces_pinned, [PIN]);
  // Absent stays absent: a record that declares none has no key, so its structural hash is unchanged.
  const [plain] = parseTasksFromYaml(RECORD(""), "W1-T13977.yaml");
  assert.equal("replaces_pinned" in plain!, false, "the YAML comment's prose is not read as an entry");
  const [notList] = parseTasksFromYaml(RECORD(`  replaces_pinned: CPUWeight=30`), "W1-T13977.yaml");
  assert.equal("replaces_pinned" in notList!, false, "a value that is not a list declares nothing");
});

test("W1-T17631 criterion 2: a W1-T13977-shaped round that changes CPUWeight=30 to CPUWeight=15 is admitted when the record names it", async (t) => {
  const { repo, put, base } = seeded(t, "replaced-pin-admitted");
  put(CPU, DERIVED);
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, [], [PIN]), undefined, "in the worktree");
  repo.git("commit", "-q", "-am", "fix: the derived weight replaces the literal 30");
  assert.equal(await readAssertionDropRefusal(repo.dir, base, "HEAD", [], [PIN]), undefined, "once committed");
  // POSITIVE CONTROL: without the entry, as at origin/main, the same round is refused.
  assert.match(String(await readAssertionDropRefusal(repo.dir, base, "HEAD")), /^fix-round-assertion-drop: .*CPUWeight=30/);
  assert.deepEqual(assertionDropVerdict([{ path: CPU, start: BEFORE, main: BEFORE, after: DERIVED }], [], [PIN]),
    { dropped: [], unmatched: [] });
});

test("W1-T17631 criterion 3: with no entry, another path, or a value held only inside a longer token, the round is refused exactly as at origin/main", async (t) => {
  const file = { path: CPU, start: BEFORE, main: BEFORE, after: DERIVED };
  const atMain = droppedAssertions([file]);
  assert.equal(atMain.length, 2, "positive control: origin/main's guard names both changed assertions");
  // W1-T17049-, W1-T16843- and W1-T17496-shaped records: an amendment that adds files declares no replaces_pinned.
  const [amendedOnly] = parseTasksFromYaml(RECORD(""), "W1-T17049.yaml");
  assert.deepEqual(droppedAssertions([file], [], amendedOnly!.replaces_pinned), atMain);
  assert.deepEqual(droppedAssertions([file], [], []), atMain, "an empty list");
  assert.deepEqual(droppedAssertions([file], [], [{ path: OTHER, value: "CPUWeight=30" }]), atMain, "an entry naming another path");
  assert.deepEqual(droppedAssertions([{ ...file, path: `./${CPU}` }], [], [PIN]).length, 2, "a path matches only when equal");
  // Whole token: value 30 does not name CPUWeight=300, nor 300 in CPUWeight=30.
  const big = BEFORE.replaceAll("CPUWeight=30", "CPUWeight=300");
  const bigFile = { path: CPU, start: big, main: big, after: DERIVED };
  for (const value of ["30", "CPUWeight=3", "Weight=30"]) {
    assert.deepEqual(droppedAssertions([bigFile], [], [{ path: CPU, value }]), droppedAssertions([bigFile]), value);
  }
  assert.equal(replacedPinHeld(CPU, PINNED, { path: CPU, value: "30" }), true, "30 is a whole token in CPUWeight=30");
  assert.equal(replacedPinHeld(CPU, PINNED, { path: CPU, value: "300" }), false);
  assert.equal(replacedPinHeld(CPU, `assert.equal(a.b, 1);`, { path: CPU, value: "a.b" }), true, "a value is literal, never a regex");
  assert.equal(replacedPinHeld(CPU, `assert.equal(aXb, 1);`, { path: CPU, value: "a.b" }), false);
  // An entry exempts only the statements that hold its value; another dropped assertion in the same file stays refused.
  const unrelated = BEFORE.replace(`  ${PINNED}\n`, `  ${PINNED}\n  assert.equal(fx.units, 2);\n`);
  assert.deepEqual(droppedAssertions([{ path: CPU, start: unrelated, main: unrelated, after: unrelated.replace("units, 2", "units, 3") }], [], [PIN]),
    [`${CPU}: "assert.equal(fx.units, 2);"`], "an assertion without the value stays refused");
  // Through git, the refusal at origin/main is byte-for-byte the same with a non-matching entry, plus the entry it names.
  const { repo, put, base } = seeded(t, "replaced-pin-refused");
  put(CPU, BEFORE.replace(`  ${PINNED}\n`, ""));
  assert.equal(await readAssertionDropRefusal(repo.dir, base), refusalAt(CPU, PINNED));
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, [], []), refusalAt(CPU, PINNED));
});

test("W1-T17631 criterion 4: the PR's own acceptance-proof assertions stay exempt exactly as proofHeldAssertions decides", async (t) => {
  const { repo, put, base } = seeded(t, "replaced-pin-proof");
  put(CPU, DERIVED);
  for (const pins of [[], [{ path: OTHER, value: "CPUWeight=30" }]]) {
    assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, ["unit test: the session cpu weight"], pins), undefined,
      `the proof's own test may change (${pins.length} entries)`);
    assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, [`unit test: ${CPU}`], pins), undefined, "by path");
    assert.match(String(await readAssertionDropRefusal(repo.dir, base, undefined, ["unit test: another test"], pins)),
      /^fix-round-assertion-drop: /, "a proof naming another test exempts nothing");
  }
});

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
type Row = Record<string, unknown> & { step: string };

/** The unmet finding; `namesSuite` makes it name the suite, which W1-T15064's expectation-rewrite guard reads as asked. */
function review(headSha: string, met: boolean, namesSuite = true): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: namesSuite ? `the session weight is derived; the-session-cpu-weight-is-set-where-it-competes-with-the-fleet.test.ts pins 30`
      : "the session weight is derived",
      proof: "unit test: derived weight", met, reason: "weight",
      proof_exec: "not_executable" }] };
}

type Pin = { path: string; value: string };
/** W1-T18220: a scope amendment merged while the round waited. `main` and `branch` are the pins each tree's record names;
 *  `ops` keeps the record in the ops catalog. */
interface Amended { main?: Pin[]; branch?: Pin[]; ops?: boolean }
const EXTRA = "src/lib/session-weight.ts";
const SHARD = `plan/tasks.d/${TASK}-fixture.yaml`;
const amendedRecord = (files: string[], pins?: Pin[]) => [
  `- id: ${TASK}`, `  title: derive the session weight`, `  repo: remudero`, `  depends_on: []`, `  type: implement`,
  `  verify: auto`, `  status: queued`, `  files:`, ...files.map((file) => `    - ${file}`),
  `  acceptance:`, `    - claim: the session weight is derived`, `      proof: "unit test: derived weight"`,
  ...(pins ? [`  replaces_pinned:`, ...pins.map((pin) => `    - {path: ${pin.path}, value: ${pin.value}}`)] : []), ``,
].join("\n");

/** One fix rung through the real runFixRung: the worker writes DERIVED and the harness commits it. */
async function fixRung(t: TestContext, replaces_pinned?: Pin[], namesSuite = true, amended?: Amended) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "replaced-pin-rung" });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(CPU, BEFORE);
  put("plan/tasks.yaml", "[]\n");
  if (amended && !amended.ops) put(SHARD, amendedRecord([CPU]));
  repo.git("add", "-A");
  repo.git("commit", "-m", "seed the pinned assertion");
  let base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  const rows: Row[] = [];
  let amendment: Partial<Parameters<typeof runFixRung>[0]["deps"]> = {};
  if (amended) {
    const origin = gitRepo({ scope: t, bare: true, kind: "replaced-pin-origin" });
    repo.addRemote("origin", origin.dir);
    // The round merges main itself, and a CI runner has no git identity of its own.
    repo.git("config", "user.name", "fixture");
    repo.git("config", "user.email", "fixture@example.invalid");
    // Main gains the amended record; the branch gains one of its own when it names pins.
    repo.git("checkout", "-q", "--detach", base);
    if (!amended.ops) put(SHARD, amendedRecord([CPU, EXTRA], amended.main));
    put("README.md", "main moved on\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "the scope amendment");
    repo.git("push", "-q", "origin", "HEAD:refs/heads/main");
    repo.git("checkout", "-q", branch);
    if (amended.branch) {
      put(SHARD, amendedRecord([CPU], amended.branch));
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", "the branch names a pin of its own");
      base = repo.git("rev-parse", "HEAD");
    }
    const asked = { step: "fix.scope_amendment", task_id: TASK, pr_number: 23016, head_sha: base, outcome: "created", paths: [EXTRA] };
    const amendmentUrl = "https://github.com/craigoley/remudero/pull/99";
    rows.push(amended.ops ? { ...asked, catalog: "ops" } : asked);
    if (amended.ops) put("state/plan-destination.json", JSON.stringify({ repository: "acme/ops", kinds: [] }));
    amendment = {
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => ({ path: SHARD, text: amendedRecord([CPU]) }), worktreeAdd: () => {}, worktreeRemove: () => {},
        writeFile: () => {}, gitAdd: () => {}, gitCommit: () => "amendment", gitPush: () => {}, probeExisting: () => undefined,
        createPr: () => assert.fail("the amendment has already merged"), worktreePathFor: () => "/amendment",
        lookupIdentity: () => ({ amendmentUrl, amendmentNumber: 99, merged: true }), recordIdentity: () => {},
        updateBranch: () => assert.fail("a clean local merge asks for no branch update"),
      },
      ...(amended.ops ? { opsScopeAmendment: { catalogLookup: {
        opsSnapshot: { outcome: "ok", counts: {} as OpsCatalogSnapshot["counts"],
          plan: mergePlanBlobs([{ label: `tasks.d/${TASK}-fixture.yaml`, text: amendedRecord([CPU, EXTRA], amended.main) }]) } as OpsCatalogSnapshot,
        readLastGood: async () => ({ outcome: "none", reason: "no_record" } as const),
      } } } : {}),
    };
  }
  const prompts: string[] = [];
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  await runFixRung({
    taskId: TASK, runId: "replaced-pin-run",
    task: { id: TASK, title: "derive the session weight", files: [CPU], ...(replaces_pinned ? { replaces_pinned } : {}) },
    prUrl: "https://github.com/craigoley/remudero/pull/23016", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review(base, false, namesSuite),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args) => {
        prompts.push(String(args.prompt));
        if (prompts.length === 1) put(CPU, DERIVED);
        return {
          sessionId: "replaced-pin-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): derive the session weight",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true),
      push: (_cwd: string, _branch: string, sha?: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => rows,
      log: (step: string, extra?: Record<string, unknown>) =>
        rows.push({ step, task_id: TASK, run_id: "replaced-pin-run", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account: (result: WorkerResult) => result,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "--", CPU);
          if (!repo.git("diff", "--cached", "--name-only", "--", CPU)) return { committed: false, undeclared: [] };
          repo.git("commit", "-m", "fix(review): derive the session weight");
          const sha = repo.git("rev-parse", "HEAD");
          harnessCommits.push(sha);
          return { committed: true, sha, undeclared: [] };
        },
        ahead: () => 1,
      }),
      ...amendment,
    },
  }, fixCommandHost());
  return { rows, pushes, harnessCommits };
}

test("W1-T17631 criterion 5: the fix rung passes the task's replaces_pinned to the guard, and a refusal names an entry that matched nothing", async (t) => {
  const admitted = await fixRung(t, [PIN]);
  assert.equal(admitted.harnessCommits.length, 1, JSON.stringify(admitted.rows.filter((row) => row.step === "fix.commit_refused" || row.step === "fix.rename_dodge_turn")));
  assert.deepEqual(admitted.pushes, admitted.harnessCommits);
  assert.equal(admitted.rows.some((row) => row.step === "fix.commit_refused"), false);
  // POSITIVE CONTROL: the same round with no entry is refused at the rung, as at origin/main.
  const plain = await fixRung(t);
  assert.deepEqual(plain.pushes, []);
  assert.ok(plain.rows.some((row) => row.step === "fix.commit_refused" && String(row.reason).startsWith("fix-round-assertion-drop:")));
  // An entry that matches no dropped assertion is named in the refusal, so its author sees which one missed.
  const missed = { path: CPU, value: "CPUWeight=45" };
  const wrong = await fixRung(t, [missed]);
  assert.deepEqual(wrong.pushes, []);
  const reasons = wrong.rows.filter((row) => row.step === "fix.commit_refused").map((row) => String(row.reason));
  assert.ok(reasons.length >= 1);
  for (const reason of reasons) {
    assert.ok(reason.endsWith(`; no dropped assertion matched replaces_pinned ${CPU} (value "CPUWeight=45")`), reason);
  }
  assert.equal(assertionDropRefusal([`${CPU}: "x"`], [missed]),
    `fix-round-assertion-drop: the round removes or changes a main-held assertion at ${CPU}: "x"; no dropped assertion matched replaces_pinned ${CPU} (value "CPUWeight=45")`);
  assert.equal(assertionDropRefusal([], [missed]), undefined, "an unmatched entry alone refuses nothing");
});

test("W1-T17631 criterion 6: a replaces_pinned entry counts as naming its file for the expectation-rewrite guard; every other unnamed rewrite is still refused", async (t) => {
  const { repo, put, base } = seeded(t, "replaced-pin-expectation");
  const git = async (args: string[]) => repo.git(...args);
  const read = (finding: unknown, pins?: { path: string; value: string }[]) =>
    readExpectationRewriteRefusal(git, repo.dir, base, undefined, finding, (error) => assert.fail(error), pins);
  const unnamed = [{ claim: "the session weight is derived" }];
  put(CPU, DERIVED);
  // POSITIVE CONTROL: as at origin/main, a finding that does not name the suite refuses the rewrite.
  assert.match(String(await read(unnamed)), /^fix-round-expectation-rewrite: .*CPUWeight=30/);
  assert.equal(await read(unnamed, [PIN]), undefined, "the entry names the file and the value");
  for (const pin of [{ path: OTHER, value: "CPUWeight=30" }, { path: CPU, value: "CPUWeight=3" }, { path: CPU, value: "CPUWeight=45" }]) {
    assert.match(String(await read(unnamed, [pin])), /^fix-round-expectation-rewrite: /, JSON.stringify(pin));
  }
  // An entry exempts only expectations holding its value: another rewrite in the same file stays refused.
  put(CPU, BEFORE.replace(`  ${PINNED}\n`, `  ${PINNED}\n  assert.equal(fx.units, 2);\n`));
  repo.git("commit", "-q", "-am", "the PR adds a units expectation");
  const added = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", added);
  put(CPU, BEFORE.replace(`  ${PINNED}\n`, `  ${PINNED}\n  assert.equal(fx.units, 3);\n`));
  const refusal = await readExpectationRewriteRefusal(git, repo.dir, added, undefined, unnamed, (error) => assert.fail(error), [PIN]);
  assert.match(String(refusal), /fx\.units, 2/);
  assert.doesNotMatch(String(refusal), /CPUWeight/);
  // Through the real rung: an unnamed finding with the entry commits; without it the round is refused.
  const admitted = await fixRung(t, [PIN], false);
  assert.equal(admitted.harnessCommits.length, 1,
    JSON.stringify(admitted.rows.filter((row) => row.step === "fix.commit_refused" || row.step === "fix.rename_dodge_turn")));
  assert.deepEqual(admitted.pushes, admitted.harnessCommits);
  const plain = await fixRung(t, undefined, false);
  assert.deepEqual(plain.pushes, []);
});

const refusals = (rows: Row[]) => rows.filter((row) => row.step === "fix.commit_refused").map((row) => String(row.reason));
const tookAmendment = (rows: Row[]) => rows.some((row) => row.step === "fix.scope_amendment" && row.outcome === "amendment_merged");
const dump = (rows: Row[]) => JSON.stringify(rows.filter((row) => /commit_refused|scope_amendment|stood_down/.test(row.step)));

for (const ops of [false, true]) {
  const where = ops ? "ops catalog" : "public plan";
  test(`W1-T18220 (${where}): a round resumed after an amendment honours the replaces_pinned entry the amendment added`, async (t) => {
    const resumed = await fixRung(t, undefined, true, { main: [PIN], ops });
    assert.ok(tookAmendment(resumed.rows), dump(resumed.rows));
    assert.deepEqual(refusals(resumed.rows), []);
    assert.equal(resumed.harnessCommits.length, 1, dump(resumed.rows));
    assert.deepEqual(resumed.pushes, resumed.harnessCommits);
  });

  test(`W1-T18220 (${where}): an amendment whose record names no pinned value clears the entry the round started with`, async (t) => {
    const cleared = await fixRung(t, [PIN], true, { ops });
    assert.ok(tookAmendment(cleared.rows), dump(cleared.rows));
    assert.deepEqual(cleared.pushes, []);
    assert.match(refusals(cleared.rows)[0] ?? "", /^fix-round-assertion-drop: /);
  });
}

test("W1-T18220: a replaces_pinned entry that exists only on the pull request branch exempts nothing", async (t) => {
  // The branch's entry merges cleanly with main's record, so the merged tree does hold it; main's record does not.
  const own = await fixRung(t, undefined, true, { branch: [PIN] });
  assert.ok(tookAmendment(own.rows), dump(own.rows));
  assert.deepEqual(own.pushes, []);
  assert.match(refusals(own.rows)[0] ?? "", /^fix-round-assertion-drop: /);
});
