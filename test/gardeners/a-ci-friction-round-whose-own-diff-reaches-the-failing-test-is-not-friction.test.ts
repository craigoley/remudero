/**
 * W1-T13525: a failing test's red on the pull request whose OWN diff changed that test (or a src/ or scripts/ module it
 * imports at runtime) is the PR's development, not friction; and a remedy is never owned by a .github/workflows/ file.
 * Every claim runs the real gardener spec, the real ledger-round reader and the real git owner search over a git fixture.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  CI_FRICTION_LEDGER_STEPS, CI_FRICTION_OWN_RED_READS_PER_PASS, ciFrictionGardenSpec, ciFrictionLadder, ciFrictionRoundsFromLedger, ciFrictionShardYaml, ciFrictionWorkflowScriptOwner,
  gitCiFrictionOwnerSearch, withoutOwnRedRounds, type CiFrictionGardenSources,
} from "#src/lib/ci-friction-gardener.js";
import { locateCiFrictionOwner, type OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { runGarden, type GardenCheckout, type GardenerDeps } from "#src/lib/gardener.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const FILE = "test/thing.test.ts";
const IMPORTED = "src/lib/thing.ts";
const TEST_TEXT = 'import { thing } from "#src/lib/thing.js";\nexport const ok = thing();\n';
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const WORKFLOW = ".github/workflows/ci.yml";
const SCRIPT = "scripts/gate-check.mjs";

const pr = (head: string, n: number): LedgerRecord => ({ step: "sweep.disposed", run_id: "DAEMON-1", pr_number: n, head_sha: head, ts: new Date(NOW - 7_200_000).toISOString() }) as LedgerRecord;
const dispatch = (head: string, minutesAgo: number): LedgerRecord => ({
  step: "fix.dispatch", run_id: "DAEMON-1", round: "resume", mode: "ci-log", head_sha: head, elapsed_ms: 2_400_000,
  ts: new Date(NOW - minutesAgo * 60_000).toISOString(), ci_failures: [{ check: "ci-shard (1/8)", signature: FILE }],
}) as LedgerRecord;
const redRoundsOf = (heads: Array<[string, number]>): LedgerRecord[] =>
  [...heads.map(([head, n]) => pr(head, n)), ...heads.map(([head], i) => dispatch(head, 60 - i * 10))];

/** A repository holding the test, what it imports, and a workflow whose `gate` job runs `steps`. */
function fixture(steps: string) {
  const repo = gitRepo({ kind: "ci-friction-own-red" });
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  };
  put(WORKFLOW, `name: ci\non: [pull_request]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`);
  put(FILE, TEST_TEXT);
  put(IMPORTED, "export const thing = () => true;\n");
  put(SCRIPT, "export const gate = 1;\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { repo, put };
}

/** One real garden pass over `ledger`, with a pull request's diff answered by `diffs` (a missing PR is unread). */
function pass(f: ReturnType<typeof fixture>, ledger: LedgerRecord[], diffs: Record<number, string[]>, gate?: string, birthPr?: number) {
  const stateDir = join(f.repo.dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const landed: string[][] = [];
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const reads: Array<[number, string | undefined]> = [];
  const land: GardenCheckout["land"] = (opts) => (landed.push(opts.paths), "https://github.com/acme/remudero/pull/1");
  const deps: GardenerDeps = {
    stateDir, repoRoot: f.repo.dir, clock: fixedClock(NOW),
    openWorkspace: () => ({ root: f.repo.dir, branch: "ci-friction-garden-1", land, dispose: () => {} }),
    log: (step, fields) => { events.push({ step, fields: (fields ?? {}) as Record<string, unknown> }); },
    seed: 1,
  };
  const git = gitCiFrictionOwnerSearch((args) => f.repo.git(...args));
  const ownerSearch = { ...git, pin: () => ownerSearch,
    ...(birthPr !== undefined ? { addedByPr: (file: string) => file === FILE ? birthPr : undefined } : {}),
    readPrChangedPaths: (n: number, head: string | undefined) => { reads.push([n, head]); return diffs[n]; } };
  const sources: CiFrictionGardenSources = {
    ledgerRecords: () => ledger,
    ...(gate ? { gateFireRates: () => ({ status: "measured" as const, prsScanned: 9, neverFired: [], alwaysFired: [],
      gates: [{ gate, prs: 9, runs: 12, redRuns: 12, refusals: 12, repaired: 12, overridden: 0, minutes: 300, redMinutes: 300, redPrs: 9 }] }) } : {}),
    planState: () => ({ tasks: [] }),
    ownerSearch,
    mintTaskId: () => "W1-T99990",
  };
  const result = runGarden(ciFrictionGardenSpec(deps, sources), deps);
  const shard = landed[0] ? loadPlanFromYaml(readFileSync(join(f.repo.dir, landed[0][0]!), "utf8"), landed[0][0]!).tasks[0] : undefined;
  return { result, landed, events, reads, shard };
}

test("W1-T13525 criterion 1: a round whose pull request's own diff reaches the failing test or its runtime import is dropped before pricing", () => {
  const rounds = ciFrictionRoundsFromLedger(redRoundsOf([["h1", 1], ["h2", 2], ["h3", 3], ["h4", 4], ["h5", 5]]));
  assert.deepEqual(rounds.map(r => r.headSha), ["h1", "h2", "h3", "h4", "h5"], "each round keeps the head it repaired");
  const diffs: Record<number, string[] | undefined> = {
    1: [IMPORTED, "docs/readme.md"], 2: [FILE], 3: ["docs/readme.md", "src/lib/unrelated.ts"], 4: undefined, 5: ["package.json"],
  };
  const calls: Array<[number, string | undefined]> = [];
  const read = withoutOwnRedRounds(rounds, {
    readSource: () => TEST_TEXT,
    readPrChangedPaths: (n, head) => { calls.push([n, head]); return diffs[n]; },
  });
  assert.deepEqual(read.kept.map(r => r.pr), [3, 4, 5], "a round that reaches neither, is unread, or changes only a root file is kept");
  assert.deepEqual(calls.map(([n, head]) => [n, head]), [[1, "h1"], [2, "h2"], [3, "h3"], [4, "h4"], [5, "h5"]]);
  assert.deepEqual(read.dropped, [], "the cause still has rounds, so it is not a dropped cause");
  // A seam that throws leaves the round priced, and says why.
  const thrown = withoutOwnRedRounds(rounds, { readSource: () => TEST_TEXT, readPrChangedPaths: () => { throw new Error("git exploded"); } });
  assert.equal(thrown.kept.length, rounds.length);
  assert.equal(thrown.unread.length, rounds.length);
  assert.match(thrown.unread[0]!.reason, /git exploded/);
  // A source the head cannot read leaves only the test's own path reachable.
  const noSource = withoutOwnRedRounds(rounds.slice(0, 2), { readSource: () => { throw new Error("absent"); }, readPrChangedPaths: (n) => diffs[n] });
  assert.deepEqual(noSource.kept.map(r => r.pr), [1]);
  assert.match(noSource.unread[0]!.reason, /imports of test\/thing\.test\.ts unread: absent/);
});

test("W1-T13525 criterion 1: the git owner search reads a merged pull request's paths from its squash commit", () => {
  const f = fixture("      - run: echo hi\n");
  f.put("src/lib/other.ts", "export const o = 1;\n");
  f.put("docs/a.md", "a\n");
  f.repo.git("add", ".");
  f.repo.git("commit", "-qm", "feat(x): land other (#41)");
  f.repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const search = gitCiFrictionOwnerSearch((args) => f.repo.git(...args));
  assert.deepEqual([...search.readPrChangedPaths!(41, "abc") ?? []].sort(), ["docs/a.md", "src/lib/other.ts"]);
  assert.equal(search.readPrChangedPaths!(42, "abc"), undefined, "a pull request with no squash commit is unread");
});

test("W1-T13525 criterion 2: own-red receipts include birth rounds and every PR/path when a cause is fully dropped", () => {
  assert.ok(CI_FRICTION_LEDGER_STEPS.includes("ci-friction.own_red_dropped"), "rotation keeps the dropped-cause receipt");
  const f = fixture("      - run: echo hi\n");
  const ledger = redRoundsOf([["h1", 1], ["h2", 2], ["h3", 3]]);
  const own = pass(f, ledger, { 1: [IMPORTED], 2: [FILE], 3: [FILE, "docs/x.md"] }, undefined, 1);
  assert.equal(own.result.prUrl, undefined, "nothing is filed");
  assert.deepEqual(own.landed, []);
  const rows = own.events.filter(e => e.step === "ci-friction.own_red_dropped");
  assert.equal(rows.length, 1, "one decision row names every cause dropped");
  assert.deepEqual(rows[0]!.fields.causes, [{ cause: `check:test:${FILE}`, prs: [1, 2, 3], reached: { 1: [FILE], 2: [FILE], 3: [FILE] } }]);
  assert.deepEqual(own.events.find(e => e.step === "ci-friction.pass")?.fields, { resumed_units: 0, fresh_units: 1 },
    "own-red attribution leaves the restart pass receipt's shape stable");
  // The control: the same rounds on pull requests whose diffs reach neither the test nor its imports are filed.
  const control = pass(fixture("      - run: echo hi\n"), ledger, { 1: ["docs/a.md"], 2: ["docs/b.md"], 3: ["docs/c.md"] });
  assert.equal(control.events.filter(e => e.step === "ci-friction.own_red_dropped").length, 0);
  assert.ok(control.result.prUrl, `the unreached cause is drafted (events: ${control.events.map(e => e.step).join(", ")})`);

  // A cause made only of birth rounds still emits the complete decision row; no non-birth
  // round is present to make an incomplete aggregation accidentally observable.
  const birthOnlyPass = pass(fixture("      - run: echo hi\n"), redRoundsOf([["birth", 7]]), {}, undefined, 7);
  assert.equal(birthOnlyPass.result.prUrl, undefined);
  assert.deepEqual(birthOnlyPass.events.find(e => e.step === "ci-friction.own_red_dropped")?.fields.causes,
    [{ cause: `check:test:${FILE}`, prs: [7], reached: { 7: [FILE] } }]);
  assert.deepEqual(birthOnlyPass.events.find(e => e.step === "ci-friction.pass")?.fields, { resumed_units: 0, fresh_units: 1 });
  const birthOnly = withoutOwnRedRounds(ciFrictionRoundsFromLedger(redRoundsOf([["birth", 7]])), { addedByPr: () => 7 });
  assert.deepEqual(birthOnly.kept, []);
  assert.deepEqual(birthOnly.dropped, [{ cause: `check:test:${FILE}`, prs: [7], reached: { 7: [FILE] } }]);
});

test("W1-T13525 criterion 3: no ci-friction shard names a workflow: it names the script the declaring job runs, or escalates as no-owner", () => {
  const owned = fixture(`      - uses: actions/checkout@v4\n      - run: |\n          echo start\n          node --import tsx ${SCRIPT} --strict\n`);
  const drafted = pass(owned, [], {}, "gate");
  assert.ok(drafted.result.prUrl, `drafted (events: ${drafted.events.map(e => e.step).join(", ")})`);
  assert.equal(drafted.shard?.files?.[0], SCRIPT);
  assert.deepEqual(drafted.shard?.files?.filter(file => file.startsWith(".github/workflows/")), []);

  const unowned = fixture("      - run: npm run lint\n      - run: echo done\n");
  const held = pass(unowned, [], {}, "gate");
  assert.equal(held.result.prUrl, undefined, "no PR files a workflow-owned shard");
  assert.deepEqual(held.landed, []);
  const escalated = held.events.find(e => e.step === "ci-friction.remedy_escalated");
  assert.equal(escalated?.fields.hold_reason, "no-owner");
  assert.match(String(escalated?.fields.why), /\.github\/workflows\/ci\.yml declares the job for this check, but job gate's run steps invoke no tracked src\/ or scripts\/ file/);

  // The emitter itself never writes a workflow path.
  const price = { cause: { kind: "check" as const, name: "gate" }, minutes: 30, rounds: 3, prs: 3 };
  assert.throws(() => ciFrictionShardYaml({ price, rung: 1, owner: { files: [WORKFLOW], why: ["x"] }, rounds: [] }, "W1-T99991"), /names a \.github\/workflows\/ file/);
});

test("W1-T13525 criterion 4: a red the diff cannot reach still files, and the workflow owner search still answers the declaring workflow", () => {
  const f = fixture(`      - run: node ${SCRIPT}\n`);
  const ledger = redRoundsOf([["h1", 1], ["h2", 2], ["h3", 3]]);
  const filed = pass(f, ledger, { 1: ["docs/a.md"], 2: ["src/lib/unrelated.ts"], 3: ["docs/c.md"] });
  assert.deepEqual([...new Set(filed.reads.map(([n]) => n))], [1, 2, 3], "each pull request's diff was read against its red");
  assert.ok(filed.result.prUrl, `priced and filed (events: ${filed.events.map(e => e.step).join(", ")})`);
  assert.deepEqual(filed.shard?.files?.slice(0, 1), [IMPORTED], "owned by the code the failing test imports, as before");
  // The owner search itself still answers the workflow, and a ladder that does not map it still reports it.
  const search = gitCiFrictionOwnerSearch((args) => f.repo.git(...args));
  assert.deepEqual(locateCiFrictionOwner("check:gate", [], search)?.files, [WORKFLOW]);
  const ladder = (owners: OwnerSearch) => ciFrictionLadder({
    priced: [{ cause: { kind: "check", name: "gate" }, minutes: 30, rounds: 3, prs: 3 }], rounds: [], tasks: [], receipts: new Set(),
    escalated: new Set(), ownerSearch: owners, nowMs: NOW,
  }).next?.decision;
  const plain = ladder(search);
  assert.deepEqual(plain?.kind === "draft" ? plain.owner.files : undefined, [WORKFLOW]);
});

test("W1-T13525 criterion 1: a pass reads a bounded number of pull request diffs, and a birth round or an absent seam changes nothing else", () => {
  const many = ciFrictionRoundsFromLedger(redRoundsOf(Array.from({ length: CI_FRICTION_OWN_RED_READS_PER_PASS + 2 }, (_, i) => [`h${i}`, i + 1] as [string, number])));
  let reads = 0;
  const bounded = withoutOwnRedRounds(many, { readSource: () => TEST_TEXT, readPrChangedPaths: () => { reads++; return [FILE]; } });
  assert.equal(reads, CI_FRICTION_OWN_RED_READS_PER_PASS);
  assert.equal(bounded.kept.length, 2, "the rounds past the bound are kept, unread");
  assert.deepEqual(bounded.unread.map(u => u.reason), ["past the per-pass diff read bound", "past the per-pass diff read bound"]);
  assert.equal(bounded.dropped.length, 0);
  assert.equal(withoutOwnRedRounds(many, {}).kept.length, many.length, "no diff seam keeps every round");
  const birth = withoutOwnRedRounds(many.slice(0, 3), { addedByPr: () => 2 });
  assert.deepEqual(birth.kept.map(r => r.pr), [1, 3], "the birth round is dropped as before");
  assert.deepEqual(birth.dropped, [], "a birth drop is reported only when it leaves its cause with no rounds");
});

test("W1-T13525 criterion 3: a workflow owner maps to the first tracked script a node or bash step invokes, else says why not", () => {
  const owner = { files: [WORKFLOW], why: [`${WORKFLOW}: declares job gate for gate`], failingTest: FILE };
  const search = (yaml: string, tracked: string[] = [SCRIPT]): OwnerSearch => ({
    filesContaining: () => [], fileExists: (file) => tracked.includes(file), readSource: () => yaml,
  });
  const jobOf = (run: string) => `jobs:\n  gate:\n    steps:\n      - uses: actions/checkout@v4\n      - name: no run\n      - run: |\n${run.split("\n").map(l => `          ${l}`).join("\n")}\n`;
  const mapped = ciFrictionWorkflowScriptOwner(owner, search(jobOf(`make && npx tsx ./${SCRIPT} --x`)));
  assert.ok("files" in mapped && mapped.files[0] === SCRIPT && mapped.failingTest === FILE, JSON.stringify(mapped));
  const second = ciFrictionWorkflowScriptOwner(owner, search(jobOf(`bash scripts/untracked.sh\nsh "scripts/gate.sh" | tee out`), [ "scripts/gate.sh" ]));
  assert.ok("files" in second && second.files[0] === "scripts/gate.sh", "an untracked script is skipped for the next tracked one");
  const traversal = ciFrictionWorkflowScriptOwner(owner, search(jobOf("node scripts/../package.json")));
  assert.ok("refusal" in traversal && /invoke no tracked src\/ or scripts\/ file/.test(traversal.refusal), JSON.stringify(traversal));
  const npmOnly = ciFrictionWorkflowScriptOwner(owner, search(jobOf(`npm run lint -- ${SCRIPT}`)));
  assert.ok("refusal" in npmOnly, "a path an npm script merely names is not an invocation");
  const noJob = ciFrictionWorkflowScriptOwner({ files: [WORKFLOW], why: ["x"] }, search(jobOf(`node ${SCRIPT}`)));
  assert.ok("refusal" in noJob && /owner names no job/.test(noJob.refusal));
  const other = ciFrictionWorkflowScriptOwner(owner, search(`jobs:\n  other:\n    steps:\n      - run: node ${SCRIPT}\n`));
  assert.ok("refusal" in other, "only the declaring job's steps count");
  const unreadable = ciFrictionWorkflowScriptOwner(owner, { ...search(""), readSource: () => { throw new Error("boom\nsecond line"); } });
  assert.ok("refusal" in unreadable && /could not be read \(boom\)/.test(unreadable.refusal), JSON.stringify(unreadable));
  assert.ok("refusal" in ciFrictionWorkflowScriptOwner(owner, { filesContaining: () => [], fileExists: () => true }), "no source reader is no owner");
});
