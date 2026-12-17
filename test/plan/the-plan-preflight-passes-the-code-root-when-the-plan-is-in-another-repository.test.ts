import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { formatReservationAnchorMessage } from "#src/lib/task-id-reservation.js";
import { planPrPreflight, planPrPreflightAsync, planPrPreflightAtCommit, planPrPreflightAtCommitAsync, type PlanPrPreflightChecks, type PlanPrPreflightAsyncChecks } from "#src/lib/plan-pr-emitter.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function put(path: string, text: string): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
const BODY = "Acceptance:\n- fixture proof | grep: fixture in src/lib/held.ts\n";
const GREEN = () => ({ status: 0, output: "fixture check passed" });
const otherChecks = { taskIdExistence: GREEN, shardCensus: GREEN, checkProof: () => 0 };
function asAsyncChecks(checks: PlanPrPreflightChecks): PlanPrPreflightAsyncChecks {
  const { lintPlan, taskIdExistence, shardCensus, checkProof, ...common } = checks;
  return { ...common,
    ...(lintPlan ? { lintPlan: async (...args: Parameters<NonNullable<PlanPrPreflightChecks["lintPlan"]>>) => lintPlan(...args) } : {}),
    ...(taskIdExistence ? { taskIdExistence: async (...args: Parameters<NonNullable<PlanPrPreflightChecks["taskIdExistence"]>>) => taskIdExistence(...args) } : {}),
    ...(shardCensus ? { shardCensus: async (...args: Parameters<NonNullable<PlanPrPreflightChecks["shardCensus"]>>) => shardCensus(...args) } : {}),
    ...(checkProof ? { checkProof: async (...args: Parameters<NonNullable<PlanPrPreflightChecks["checkProof"]>>) => checkProof(...args) } : {}),
  };
}
function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "cross-catalog-preflight").dir;
  const code = gitRepo({ scope: t, kind: "preflight-code" });
  const plan = gitRepo({ scope: t, kind: "preflight-plan" });
  const trace = join(root, "lint-argv.ndjson");
  const program = `import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(trace)},JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)})+String.fromCharCode(10));`;
  put(join(code.dir, "scripts/fixture-lint.mjs"), program);
  put(join(code.dir, "scripts/lint-plan-precheck.mjs"), program);
  put(join(code.dir, "package.json"), JSON.stringify({ scripts: { "lint-plan:fast": "node scripts/fixture-lint.mjs --base origin/main" } }));
  put(join(code.dir, "src/lib/held.ts"), "export const fixture = true;\n");
  put(join(code.dir, "plan/tasks.yaml"), "[]\n");
  code.git("add", "--all"); code.git("commit", "-qm", "code fixture");
  put(join(plan.dir, "plan/tasks.yaml"), "[]\n");
  plan.git("add", "--all"); plan.git("commit", "-qm", "plan fixture base");
  plan.git("update-ref", "refs/remotes/origin/main", "HEAD");
  plan.git("commit", "--allow-empty", "-qm", "plan fixture head");
  return { root, code, plan, trace };
}
function traced(path: string): Array<{cwd: string; args: string[]; identity?: string}> {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
}

test("all four preflight forms pass the caller public pin to the task-id child and omit it when unpinned", async t => {
  const f = fixture(t);
  const program = `import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(f.trace)},JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)})+String.fromCharCode(10));`;
  put(join(f.code.dir, "scripts/task-id-existence-check.mjs"), program);
  const publicCommit = f.code.git("rev-parse", "HEAD");
  const input = { cwd: f.plan.dir, title: "chore(plan): fixture", body: BODY, codeRoot: f.code.dir, publicCommit };
  const checks = { lintPlan: GREEN, shardCensus: GREEN, checkProof: () => 0 };
  const head = f.plan.git("rev-parse", "HEAD");
  const results = [planPrPreflight(input, checks), await planPrPreflightAsync(input, asAsyncChecks(checks)),
    planPrPreflightAtCommit(f.plan.dir, head, input, checks), await planPrPreflightAtCommitAsync(f.plan.dir, head, input, asAsyncChecks(checks))];
  for (const result of results) { assert.equal(result.ok, true, JSON.stringify(result)); assert.deepEqual(result.unreadable, []); }
  const calls = traced(f.trace);
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.ok(call.args.includes("--public-commit"));
    assert.equal(call.args[call.args.indexOf("--public-commit") + 1], publicCommit);
  }
  const unpinned = planPrPreflight({ ...input, publicCommit: undefined }, checks);
  assert.equal(unpinned.ok, true);
  assert.equal(traced(f.trace).at(-1)!.args.includes("--public-commit"), false);
});

test("W1-T12205 criterion 1: all four real preflight forms pass --code-root to the configured lint child", async t => {
  const f = fixture(t); const input = { cwd: f.plan.dir, title: "chore(plan): fixture", body: BODY, codeRoot: f.code.dir };
  const program = `import {appendFileSync,readFileSync} from 'node:fs';appendFileSync(${JSON.stringify(f.trace)},JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),identity:readFileSync(process.cwd()+'/plan/identity.txt','utf8')})+String.fromCharCode(10));`;
  put(join(f.code.dir, "scripts/fixture-lint.mjs"), program); put(join(f.code.dir, "scripts/lint-plan-precheck.mjs"), program);
  f.code.git("add", "--all"); f.code.git("commit", "-qm", "trace the actual plan tree");
  put(join(f.plan.dir, "plan/identity.txt"), "target"); f.plan.git("add", "--all"); f.plan.git("commit", "-qm", "target plan commit");
  const head = f.plan.git("rev-parse", "HEAD");
  put(join(f.plan.dir, "plan/identity.txt"), "current"); f.plan.git("add", "--all"); f.plan.git("commit", "-qm", "newer plan commit");
  const pr = { title: input.title, body: input.body, codeRoot: input.codeRoot };
  const results = [planPrPreflight(input, otherChecks), await planPrPreflightAsync(input, asAsyncChecks(otherChecks)),
    planPrPreflightAtCommit(f.plan.dir, head, pr, otherChecks), await planPrPreflightAtCommitAsync(f.plan.dir, head, pr, asAsyncChecks(otherChecks))];
  for (const result of results) { assert.equal(result.ok, true, JSON.stringify(result)); assert.deepEqual(result.unreadable, []); }
  const calls = traced(f.trace); assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(c => c.identity), ["current", "current", "target", "target"]);
  for (const call of calls) {
    assert.equal(call.args[call.args.indexOf("--code-root") + 1], realpathSync(f.code.dir));
    assert.notEqual(call.cwd, realpathSync(f.code.dir));
  }
});

test("W1-T12205 criterion 2: sync and gardener-shaped async proof readers use the code checkout", async t => {
  const f = fixture(t); const seen: string[] = [];
  const checks = { lintPlan: GREEN, taskIdExistence: GREEN, shardCensus: GREEN,
    checkProof: (cwd: string) => { seen.push(cwd); return existsSync(join(cwd, "src/lib/held.ts")) ? 0 : 1; } };
  const input = { cwd: f.plan.dir, title: "chore(plan): fixture", body: BODY, codeRoot: f.code.dir };
  assert.equal(planPrPreflight(input, checks).ok, true);
  assert.equal((await planPrPreflightAsync(input, asAsyncChecks(checks))).ok, true);
  assert.deepEqual(seen, [realpathSync(f.code.dir), realpathSync(f.code.dir)]);
});

test("ops status body proofs run from the candidate plan while the public checkout supplies the proof runner", async t => {
  const f = fixture(t);
  const marker = "OPS_STATUS_SENTINEL_18306";
  put(join(f.plan.dir, "plan/tasks.yaml"), `- id: ${marker}\n  status: merged\n`);
  f.plan.git("add", "plan/tasks.yaml"); f.plan.git("commit", "-qm", "ops status candidate");
  const head = f.plan.git("rev-parse", "HEAD");
  assert.equal(f.plan.git("show", "origin/main:plan/tasks.yaml").includes(marker), false);
  assert.equal(f.plan.git("show", `${head}:plan/tasks.yaml`).includes(marker), true);
  const input = { cwd: f.plan.dir, title: "chore(plan): fixture", body: `Acceptance:\n- ops status is visible | grep: ${marker} in plan/tasks.yaml\n`,
    codeRoot: REPO_ROOT, bodyProofRoot: "plan" as const };
  const checks = { lintPlan: GREEN, taskIdExistence: GREEN, shardCensus: GREEN };
  const directSync = planPrPreflight(input, checks);
  assert.equal(directSync.ok, true, JSON.stringify(directSync));
  const direct = await planPrPreflightAsync(input, asAsyncChecks(checks));
  assert.equal(direct.ok, true, JSON.stringify(direct));
  assert.deepEqual(direct.unreadable, []);
  const committedSync = planPrPreflightAtCommit(f.plan.dir, head,
    { title: input.title, body: input.body, codeRoot: input.codeRoot, bodyProofRoot: input.bodyProofRoot }, checks);
  assert.equal(committedSync.ok, true, JSON.stringify(committedSync));
  const committed = await planPrPreflightAtCommitAsync(f.plan.dir, head,
    { title: input.title, body: input.body, codeRoot: input.codeRoot, bodyProofRoot: input.bodyProofRoot }, asAsyncChecks(checks));
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.deepEqual(committed.unreadable, []);
  const wrongRoot = await planPrPreflightAsync({ ...input, bodyProofRoot: "code" }, asAsyncChecks(checks));
  assert.equal(wrongRoot.ok, false, JSON.stringify(wrongRoot));
  assert.ok(wrongRoot.failures.some(failure => failure.check === "proof-discrimination"));
});

test("W1-T12205 criterion 2: the actual task-ID CLI resolves declarations in both catalogs without a second namespace", async t => {
  const f = fixture(t); const origin = gitRepo({ bare: true, scope: t }); const opsOrigin = gitRepo({ bare: true, scope: t });
  f.code.addRemote("origin", origin.dir); f.plan.addRemote("origin", opsOrigin.dir);
  put(join(f.code.dir, "plan/tasks.yaml"), "- id: W1-T800\n");
  put(join(f.plan.dir, "plan/tasks.yaml"), "- id: W1-T801\n  depends_on: [W1-T800, W1-T802]\n");
  f.code.git("add", "--all"); f.code.git("commit", "-qm", "public declaration");
  f.plan.git("add", "--all"); f.plan.git("commit", "-qm", "private declaration");
  f.code.git("push", "--quiet", "origin", "HEAD:refs/rmd-id/W1-T802");
  const anchor = f.code.git("commit-tree", "HEAD^{tree}", "-m", formatReservationAnchorMessage({ branch: "ops-filing", startedAt: new Date().toISOString() }));
  f.code.git("push", "--quiet", "origin", `${anchor}:refs/rmd-id/W1-T801`);
  assert.equal(opsOrigin.git("for-each-ref", "--format=%(refname)", "refs/rmd-id/"), "");
  assert.equal(existsSync(join(f.code.dir, ".git/FETCH_HEAD")), false);
  const baseline = join(f.root, "baseline.json"); put(baseline, "[]\n");
  await withGhShim([{ when: "fixture/control", stdout: "controlled" },
    { when: "repos/fixture-owner/fixture-ops/pulls?", stdout: "[]" }], shim => {
    const control = spawnSync("gh", ["api", "fixture/control"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(control.status, 0); assert.equal(control.stdout.trim(), "controlled");
    const invokeGate = () => spawnSync(process.execPath, [join(REPO_ROOT, "scripts/task-id-existence-check.mjs"), "--cwd", f.plan.dir,
      "--code-root", f.code.dir, "--dir", "plan", "--baseline", baseline, "--base", "origin/main", "--head-ref", "ops-filing", "--owner", "fixture-owner", "--repo", "fixture-ops", "--require-open-prs"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 });
    const r = invokeGate();
    assert.equal(r.error, undefined); assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /UNKNOWN|does not resolve/);
    assert.equal(existsSync(join(f.code.dir, ".git/FETCH_HEAD")), false, "the code root is never fetched or changed");
    assert.ok(readFileSync(join(f.plan.dir, ".git/FETCH_HEAD"), "utf8").startsWith(anchor), "the actual public reservation holder is read in the plan workspace");
    f.code.git("rm", "plan/tasks.yaml"); const missing = invokeGate();
    assert.equal(missing.status, 1); assert.match(missing.stderr, /public code root plan is unreadable/);
    put(join(f.code.dir, "plan/tasks.yaml"), "- id: W1-T800\n"); f.code.git("add", "plan/tasks.yaml");
    f.code.git("remote", "remove", "origin"); const originMissing = invokeGate();
    assert.equal(originMissing.status, 2); assert.match(originMissing.stderr, /could not read the public reservation origin/);
    assert.equal(originMissing.stderr.includes(f.code.dir), false);
    assert.equal(existsSync(join(f.code.dir, ".git/FETCH_HEAD")), false);
    assert.ok(shim.calls().some(c => c.includes("repos/fixture-owner/fixture-ops/pulls?")));
  });
});

test("W1-T12205 criterion 4: no code root preserves the existing lint argv and proof cwd", async t => {
  const f = fixture(t); const program = readFileSync(join(f.code.dir, "scripts/lint-plan-precheck.mjs"), "utf8");
  put(join(f.plan.dir, "scripts/lint-plan-precheck.mjs"), program);
  const proofCwds: string[] = []; const checks = { ...otherChecks, checkProof: (cwd: string) => { proofCwds.push(cwd); return 0; } };
  const input = { cwd: f.plan.dir, title: "chore(plan): fixture", body: BODY };
  const a = planPrPreflight(input, checks), b = await planPrPreflightAsync(input, asAsyncChecks(checks));
  assert.equal(a.ok, true); assert.equal(b.ok, true); assert.deepEqual(a.unreadable, []); assert.deepEqual(b.unreadable, []);
  assert.deepEqual(traced(f.trace).map(c => c.args), [[], []]); assert.deepEqual(proofCwds, [f.plan.dir, f.plan.dir]);
});

test("W1-T12205 criterion 5: async preflight derives its code root through the real host destination resolver", async t => {
  const f = fixture(t); const state = join(f.root, "state"); const selected = join(f.root, "repos", "fixture-ops");
  f.plan.addWorktree(selected, "selected-preflight-fixture");
  put(join(state, "plan-destination.json"), JSON.stringify({ repository: "fixture-owner/fixture-ops", kinds: ["task"] }));
  const checks = { ...otherChecks, destinationStateDir: () => state, publicCodeRoot: () => f.code.dir };
  const r = await planPrPreflightAsync({ cwd: selected, title: "chore(plan): fixture", body: BODY }, asAsyncChecks(checks));
  assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(r.unreadable, []);
  const calls = traced(f.trace); assert.equal(calls.length, 1);
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--code-root") + 1], realpathSync(f.code.dir));
});


test("W1-T12205 criterion 3: the actual configured plan lint accepts a code path and refuses it when absent", async t => {
  const f = fixture(t); const loader = createRequire(import.meta.url).resolve("tsx");
  put(join(f.code.dir, "package.json"), JSON.stringify({ scripts: { "lint-plan:fast":
    `node --import ${loader} ${join(REPO_ROOT, "scripts/lint-plan-offline.mjs")} --base origin/main` } }));
  const task = ["- id: W1-T900", '  title: "The held fixture has a focused test"', "  repo: remudero", "  depends_on: []",
    "  priority: 1", "  type: implement", "  design: |", "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve", "  verify: auto", "  risk: low", "  status: queued", "  attempts: 0", "  budget_usd: 1",
    '  origin: "test-fixture:plan-preflight-apart"', "  files: [src/lib/held.ts, test/plan/held.test.ts]", "  acceptance:",
    '    - claim: "The held value is covered by its focused proof"', '      proof: "unit test: test/plan/held.test.ts"', ""].join("\n");
  put(join(f.plan.dir, "plan/tasks.d/W1-T900-held.yaml"), task);
  f.plan.git("add", "--all"); f.plan.git("commit", "-qm", "file the fixture task");
  const input = { cwd: f.plan.dir, title: "chore(plan): fixture", body: BODY, codeRoot: f.code.dir };
  const healthy = await planPrPreflightAsync(input, asAsyncChecks(otherChecks));
  assert.equal(healthy.ok, true, JSON.stringify(healthy)); assert.deepEqual(healthy.unreadable, []);
  f.code.git("rm", "src/lib/held.ts");
  const absent = await planPrPreflightAsync(input, asAsyncChecks(otherChecks));
  assert.equal(absent.ok, false, JSON.stringify(absent)); assert.ok(absent.failures.some(f => f.check === "lint-plan"));
});

test("W1-T12205 criterion 5: the selected async route defaults to the actual public engine root", async t => {
  const f = fixture(t); const state = join(f.root, "state"); const selected = join(f.root, "repos", "fixture-ops");
  f.plan.addWorktree(selected, "selected-default-engine-fixture");
  put(join(state, "plan-destination.json"), JSON.stringify({ repository: "fixture-owner/fixture-ops", kinds: ["task"] }));
  const seen: string[] = []; const checks = { ...otherChecks, lintPlan: GREEN, destinationStateDir: () => state,
    checkProof: (cwd: string) => { seen.push(cwd); return 0; } };
  const r = await planPrPreflightAsync({ cwd: selected, title: "chore(plan): fixture", body: BODY }, asAsyncChecks(checks));
  assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(seen, [realpathSync(REPO_ROOT)]);
});

test("W1-T12205 criterion 5: an unreadable selected host file refuses without exposing its contents", async t => {
  const f = fixture(t); const state = join(f.root, "state"); put(join(state, "plan-destination.json"), "private-marker:not-json");
  const r = await planPrPreflightAsync({ cwd: f.plan.dir, title: "chore(plan): fixture", body: BODY }, asAsyncChecks({ ...otherChecks,
    destinationStateDir: () => state, publicCodeRoot: () => { throw Error("must not resolve private-marker"); } }));
  assert.equal(r.ok, false); assert.equal(r.unreadable.length, 1); assert.doesNotMatch(JSON.stringify(r), /private-marker/);
});


test("W1-T12205 criterion 2: preflight runs the default task-ID child from code while keeping code read-only", async t => {
  const f = fixture(t); const origin = gitRepo({ bare: true, scope: t }); f.code.addRemote("origin", origin.dir);
  f.plan.addRemote("origin", "https://github.com/fixture-owner/fixture-ops.git");
  // Execute byte-identical shipped gate files, without an install or a dependency symlink.
  for (const path of ["scripts/task-id-existence-check.mjs", "scripts/lib/git.mjs", "scripts/lib/argv.mjs",
    "src/lib/reservation-chain.mjs", "scripts/task-id-existence-baseline.json"]) {
    const bytes = readFileSync(join(REPO_ROOT, path), "utf8"); put(join(f.code.dir, path), bytes);
    assert.equal(readFileSync(join(f.code.dir, path), "utf8"), bytes);
  }
  put(join(f.code.dir, "plan/tasks.yaml"), "- id: W1-T800\n");
  put(join(f.plan.dir, "plan/tasks.yaml"), "- id: W1-T801\n  depends_on: [W1-T800]\n");
  f.code.git("add", "--all"); f.code.git("commit", "-qm", "code gate and declaration");
  f.plan.git("add", "--all"); f.plan.git("commit", "-qm", "private declaration");
  const anchor = f.code.git("commit-tree", "HEAD^{tree}", "-m", formatReservationAnchorMessage({ branch: "ops-filing", startedAt: new Date().toISOString() }));
  f.code.git("push", "--quiet", "origin", `${anchor}:refs/rmd-id/W1-T801`);
  const checks = { lintPlan: GREEN, shardCensus: GREEN, checkProof: () => 0 };
  const input = { cwd: f.plan.dir, codeRoot: f.code.dir, title: "chore(plan): fixture", body: BODY, headRef: "ops-filing" };
  await withGhShim([{ when: "fixture/control", stdout: "controlled" },
    { when: "repos/fixture-owner/fixture-ops/pulls?", stdout: "[]" }], async shim => {
    const control = spawnSync("gh", ["api", "fixture/control"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(control.status, 0); assert.equal(control.stdout.trim(), "controlled");
    const healthy = await planPrPreflightAsync(input, asAsyncChecks(checks));
    assert.equal(healthy.ok, true, JSON.stringify(healthy)); assert.deepEqual(healthy.unreadable, []);
    assert.equal(existsSync(join(f.code.dir, ".git/FETCH_HEAD")), false);
    assert.ok(shim.calls().some(c => c.includes("repos/fixture-owner/fixture-ops/pulls?")));
    f.code.git("rm", "plan/tasks.yaml");
    const missing = await planPrPreflightAsync(input, asAsyncChecks(checks));
    assert.equal(missing.ok, false); assert.ok(missing.failures.some(f => f.check === "task-id-existence"));
  });
});


test("W1-T12205 criterion 5: missing code and an unknown source failure retain distinct private-safe reasons", async t => {
  const f = fixture(t); const missing = await planPrPreflightAsync({ cwd: f.plan.dir, title: "chore(plan): fixture", body: BODY,
    codeRoot: join(f.root, "absent-code") }, asAsyncChecks(otherChecks));
  assert.equal(missing.ok, false); assert.match(missing.unreadable[0]!.firstLine, /public-code-root-ENOENT/);
  assert.equal(JSON.stringify(missing).includes(f.root), false);
  const state = join(f.root, "state"), selected = join(f.root, "repos", "fixture-ops");
  f.plan.addWorktree(selected, "selected-unknown-engine-fixture");
  put(join(state, "plan-destination.json"), JSON.stringify({ repository: "fixture-owner/fixture-ops", kinds: ["task"] }));
  const unknown = await planPrPreflightAsync({ cwd: selected, title: "chore(plan): fixture", body: BODY }, asAsyncChecks({ ...otherChecks,
    destinationStateDir: () => state, publicCodeRoot: () => { throw Error("private-marker source cannot answer"); } }));
  assert.equal(unknown.ok, false); assert.match(unknown.unreadable[0]!.firstLine, /public-code-root-unreadable/);
  assert.doesNotMatch(JSON.stringify(unknown), /private-marker/);
});
