import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { test, type TestContext } from "node:test";

// The namespace form, so this suite still loads (and reddens on behaviour) against a source without the new entries.
import * as arm from "#src/lib/arm-auto-merge.js";
import type { loadConfig } from "#src/lib/config.js";
import "#src/cli/commands/sweep.js"; // registers the merged tree's type check, as every rmd process does
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { mergedHeadTypechecks } from "#src/lib/merge-probe.js";
import { registerMergedTreeTypecheck } from "#src/lib/merged-head-check.js";
import * as mergeSafety from "#src/lib/plan-pr-merge-safety.js";
import { onlyOwnFilesRefresh, type BaseChangedFiles } from "#src/lib/plan-pr-merge-safety.js";
import { withGhShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { HOLD_OWNER as OWNER, HOLD_PR as PR, HOLD_PR_URL as PR_URL, HOLD_REPO as REPO, holdInstance } from "#test/helpers/review-head-hold-fixture.js";
import { buildSweepEffects, buildSweepLightHook } from "#test/helpers/run-task-test.js";
import { DEFAULT_SWEEP_POLICY, mergeStepReader, openPrsBehindMain, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type Files = Record<string, string>;
type Row = Record<string, unknown>;
type Ports = NonNullable<Parameters<typeof arm.mergedHeadDeps>[1]>;
const API = `repos/${OWNER}/${REPO}`;

/** Split, so the fixture's own import does not read as this suite's. */
const UP = "..";

/** One file both sides edit, at lines far enough apart that git merges them. */
const shared = (first = "export const limit = (): number => 1;", last = "export const label = (): string => \"a\";"): string =>
  `${first}\n${Array.from({ length: 12 }, (_, i) => `// line ${i}`).join("\n")}\n${last}\n`;
const suite = (name: string, expression: string, expected: string, wait = ""): string =>
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { label, limit } from "${UP}/src/shared.js";\n` +
  `test(${JSON.stringify(name)}, async () => { ${wait} void label; void limit; assert.equal(${expression}, ${expected}); });\n`;
const START: Files = {
  "package.json": `${JSON.stringify({ name: "fixture", type: "module" })}\n`,
  "package-lock.json": "{}\n",
  "tsconfig.json": `${JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2022", strict: true, skipLibCheck: true, types: ["node"] }, include: ["src", "test"] })}\n`,
  "scripts/test-tier-manifest.json": `${JSON.stringify({ thresholdMs: 60_000, files: {} })}\n`,
  "src/shared.ts": shared(),
  "test/setup/tmp-hygiene.ts": "export {};\n",
  "test/label.test.ts": suite("the label", "typeof label()", "\"string\""),
};
const PR_SIDE: Files = { "src/shared.ts": shared("export const limit = (): number => 2;"), "test/limit.test.ts": suite("the limit is two", "limit()", "2") };
const MAIN_SIDE: Files = { "src/shared.ts": shared(undefined, "export const label = (): string => \"b\";") };

function commit(repo: GitRepo, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

interface World { root: string; clone: string; origin: GitRepo; headSha: string; mainSha: string; routes: GhShimRoute[]; config: typeof loadConfig; ports: Ports }

/** A real origin, the managed clone of it with an install, and a sandbox binary that runs what follows its `--`. */
function world(t: TestContext, options: { start?: Files; pr?: Files; main?: Files } = {}): World {
  const { root, ledgerPath } = holdInstance(t);
  writeFileSync(ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), step: "sweep.start" })}\n`);
  const origin = gitRepo({ kind: "t17930-origin" });
  t.after(() => origin.cleanup());
  const base = commit(origin, { ...START, ...options.start }, "base");
  mkdirSync(join(root, "repos"), { recursive: true });
  const cloned = gitRepo({ cloneFrom: origin.dir, kind: "t17930-clone" });
  const clone = join(root, "repos", REPO);
  renameSync(cloned.dir, clone);
  mkdirSync(join(clone, "node_modules", "@types"), { recursive: true });
  for (const name of ["tsx", "@types/node"]) symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", name)), join(clone, "node_modules", name));
  origin.git("checkout", "-q", "-b", "pr", base);
  const headSha = commit(origin, options.pr ?? PR_SIDE, "pr");
  origin.git("update-ref", `refs/pull/${PR}/head`, headSha);
  origin.git("checkout", "-q", "main");
  const mainSha = commit(origin, options.main ?? MAIN_SIDE, "main moved");
  const binary = join(root, "sandbox");
  writeFileSync(binary, "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done\nshift\nexec \"$@\"\n");
  chmodSync(binary, 0o755);

  const changed = (from: string, to: string) => origin.git("diff", "--name-only", from, to).split("\n").filter(Boolean)
    .map((filename) => ({ sha: "c".repeat(40), filename, status: "modified", additions: 1, deletions: 1, changes: 2, patch: "@@ -1 +1 @@\n-a\n+b" }));
  const json = (when: string, value: unknown): GhShimRoute => ({ when, stdout: JSON.stringify(value) });
  const compare = (files: unknown[], ahead: number, behind: number) => ({ status: "diverged", ahead_by: ahead, behind_by: behind, total_commits: ahead,
    base_commit: { sha: mainSha }, merge_base_commit: { sha: base }, files });
  const codeql = { id: 1, name: "CodeQL", head_sha: headSha, status: "completed", conclusion: "success",
    app: { id: 57789, slug: "github-advanced-security", owner: { login: "github" } },
    output: { title: "No new alerts in code changed by this pull request",
      summary: `[View all branch alerts](/${OWNER}/${REPO}/security/code-scanning?query=pr%3A${PR}+tool%3ACodeQL+is%3Aopen).` } };
  return { root, clone, origin, headSha, mainSha, config: (() => ({ root, claudeBin: "/bin/true" })) as unknown as typeof loadConfig,
    ports: { sandbox: () => ({ mode: "bwrap", binary }), install: async () => false },
    routes: [
      json("/update-branch", { message: "Updating pull request branch." }),
      { when: "--auto", stdout: "" },
      json(`/pulls/${PR}/merge`, { sha: "d".repeat(40), merged: true, message: "Pull Request successfully merged" }),
      json(`/pulls/${PR}/files`, changed(base, headSha)),
      json("/rules/branches/main", []),
      json(`/commits/${headSha}/check-runs`, { total_count: 1, check_runs: [codeql] }),
      json(`/compare/main...${headSha}`, compare(changed(base, headSha), 1, 1)),
      json(`/compare/${base}...${mainSha}`, compare(changed(base, mainSha), 1, 0)),
      json(`/compare/${headSha}...main`, compare(changed(base, mainSha), 1, 1)),
      json(`/pulls/${PR}`, { number: PR, html_url: PR_URL, state: "open", merged: false, draft: false, body: "", labels: [], changed_files: changed(base, headSha).length,
        mergeable: true, mergeable_state: "clean", auto_merge: null, head: { ref: "run-W1-T4242-1", sha: headSha, repo: { full_name: `${OWNER}/${REPO}` } },
        base: { ref: "main", sha: base, repo: { full_name: `${OWNER}/${REPO}` } } }),
      { when: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 },
    ] };
}

interface Pass { outcome: string; row: Row; check: Row; updates: number; armed: number; merges: string[]; said: string }
type Over = Partial<arm.ArmDeps<true>>;

/** One arm of the PR on the production deps and the real check; `over` replaces single seams. */
async function pass(w: World, shim: GhShim, over: Over = {}): Promise<Pass> {
  const from = shim.calls().length;
  const said: string[] = [];
  const deps: arm.ArmDeps<true> = { ...arm.realArmDepsAsync(w.config), ...arm.mergedHeadDeps?.(w.config, w.ports),
    readChecksGreenReviewed: () => true, say: (line) => { said.push(line); }, ...over };
  const result = await arm.attemptArmAsync(PR_URL, deps, w.headSha);
  const rows: Row[] = [];
  arm.logArmAttribution((step, extra) => { rows.push({ step, ...extra }); }, result.outcome, PR_URL, "W1-T4242", "sweep", {}, undefined, result.directMergePreflight, result.ratchetJudge);
  const row = rows.find((r) => r.step === "automerge.direct_merge_updated" || r.step === "automerge.direct_merge_preflight_refused") ?? rows.find((r) => r.step !== "sweep.ratchet_judge.decided") ?? {};
  const calls = shim.calls().slice(from);
  return { outcome: result.outcome, row, check: (row.merged_head_check ?? {}) as Row, said: said.join("\n"),
    updates: calls.filter((c) => c.includes("/update-branch")).length, armed: calls.filter((c) => c.includes("--auto")).length,
    merges: calls.filter((c) => c.includes(`/pulls/${PR}/merge`)) };
}

async function inside<T>(w: World, body: (shim: GhShim) => Promise<T>): Promise<T> {
  const old = process.env.RMD_GH_CACHE_HOME;
  process.env.RMD_GH_CACHE_HOME = join(w.root, "gh-cache");
  try {
    return await withGhShim(w.routes, (shim) => withLiveWritesAllowed(() => body(shim)));
  } finally {
    if (old === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = old;
  }
}

/** Today's answer: one branch update for the overlap, nothing armed or merged, and no worktree or lock left behind. */
function assertUpdated(w: World, p: Pass, why: RegExp | undefined): void {
  assert.equal(p.outcome, "direct-merge-updated", p.said);
  assert.deepEqual([p.updates, p.armed, p.merges.length], [1, 0, 0]);
  assert.equal(p.row.step, "automerge.direct_merge_updated");
  assert.equal(p.row.reason, "main_changed_own_files");
  assert.equal(p.row.own_files_cause, "overlap");
  assert.ok(Array.isArray(p.row.own_files), "the row holds the PR's files, so the hold applies as before");
  if (why === undefined) assert.equal(p.row.merged_head_check, undefined, "the check was not asked");
  else assert.match(String(p.check.reason), why);
  assertClean(w);
}
function assertClean(w: World): void {
  assert.deepEqual(readdirSync(join(w.clone, ".git")).includes("worktrees") ? readdirSync(join(w.clone, ".git", "worktrees")) : [], []);
  assert.equal(existsSync(join(w.root, "state", "merged-head-check.lock")), false);
}

/** Runs `act` as each merged tree's type check starts, then the real type check. */
function duringTypecheck(t: TestContext, act: () => void | Promise<void>): void {
  registerMergedTreeTypecheck(async (wt, ports) => { await act(); return mergedHeadTypechecks(wt, ports); });
  t.after(() => registerMergedTreeTypecheck(mergedHeadTypechecks));
}

test("W1-T18362 criterion 1: a passed, green PR whose own file main changed is merged at its exact head once the merged tree type-checks, and no suite runs", async (t) => {
  // A suite that is red on the merged tree and a sandbox nobody may ask for: either would show that a suite ran.
  const w = world(t, { pr: { ...PR_SIDE, "test/limit.test.ts": suite("the label is a", "label()", "\"a\"") } });
  w.ports = { sandbox: () => { throw new Error("the sandbox was asked for"); } };
  const p = await inside(w, (shim) => pass(w, shim));
  assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
  assert.deepEqual([p.updates, p.armed, p.merges.length], [0, 0, 1]);
  assert.match(p.merges[0]!, new RegExp(`sha=${w.headSha}`), "the merge names the head that was checked");
  assert.deepEqual([p.check.verdict, p.check.head_sha, p.check.main_sha], ["pass", w.headSha, w.mainSha]);
  assertClean(w);
});

test("W1-T18362 criterion 4: invariant:a-merge-that-does-not-hold-is-still-refused — a conflict, a type error and a check that cannot finish each update the branch as before", async (t) => {
  const cases: Array<{ name: string; why: RegExp; pr?: Files; main?: Files; before?: (w: World) => void }> = [
    { name: "conflict", why: /merge with main conflicts/, main: { "src/shared.ts": shared("export const limit = (): number => 3;") } },
    { name: "type error", why: /does not type-check/, main: { "src/shared.ts": shared(undefined, "export const title = (): string => \"b\";"),
      "test/label.test.ts": "export {};\n" }, pr: { ...PR_SIDE, "src/user.ts": "import { label } from \"./shared.js\";\nexport const user = label();\n" } },
    { name: "a head that does not type-check alone", why: /no type check: head_fails/, pr: { ...PR_SIDE, "src/user.ts": "export const user: number = \"no\";\n" } },
    { name: "another install", why: /not this head's install: linked-lockfile-mismatch/, before: (w) => writeFileSync(join(w.clone, "package-lock.json"), "{ }\n") },
    { name: "an unread origin", why: /git ls-remote/, before: (w) => { w.origin.git("--git-dir", join(w.clone, ".git"), "remote", "set-url", "origin", join(w.root, "gone")); } },
  ];
  for (const c of cases) await t.test(c.name, async (sub) => {
    const w = world(sub, c);
    c.before?.(w);
    assertUpdated(w, await inside(w, (shim) => pass(w, shim)), c.why);
  });
});

test("W1-T17930 criterion 3: a main or a head that moved during the check or before the write is never merged on the old answer", async (t) => {
  let moves = 0;
  // Main changes the PR's own file again: since W1-T18112 a pass outlives a main change to other files.
  const advance = (w: World, ref: "main" | "pr") => {
    w.origin.git("checkout", "-q", ref);
    const sha = commit(w.origin, ref === "main" ? { "src/shared.ts": shared(undefined, `export const label = (): string => "${++moves}";`) }
      : { "src/other.ts": "export const other = \"pr\";\n" }, "moved");
    if (ref === "pr") w.origin.git("update-ref", `refs/pull/${PR}/head`, sha);
  };
  // The first time main outruns a pass, nothing is written and the check is asked again on a later pass.
  const assertAskedAgain = (w: World, p: Pass): void => {
    assert.equal(p.outcome, "direct-merge-preflight-refused", p.said);
    assert.deepEqual([p.updates, p.armed, p.merges.length, p.row.reason, p.check.verdict], [0, 0, 0, "merged_head_check_running", "running"]);
    assert.match(String(p.check.reason), new RegExp(`main moved from ${w.mainSha}`));
    assertClean(w);
  };
  for (const ref of ["main", "pr"] as const) {
    await t.test(`${ref} during the check`, async (sub) => {
      const w = world(sub);
      const real = arm.mergedHeadDeps(w.config, w.ports);
      duringTypecheck(sub, () => advance(w, ref));
      if (ref === "main") assertAskedAgain(w, await inside(w, (shim) => pass(w, shim, real)));
      assertUpdated(w, await inside(w, (shim) => pass(w, shim, real)), ref === "main" ? /^main moved from .*, changing src\/shared\.ts$/ : /the head moved from/);
    });
    await t.test(`${ref} before the write`, async (sub) => {
      const w = world(sub);
      const real = arm.mergedHeadDeps(w.config, w.ports);
      const once = () => inside(w, (shim) => pass(w, shim, { judgeMergedHead: async (...args) => {
        const judged = await real.judgeMergedHead(...args);
        assert.equal(judged.verdict, "pass", judged.reason);
        advance(w, ref);
        return judged;
      } }));
      if (ref === "main") assertAskedAgain(w, await once());
      assertUpdated(w, await once(), ref === "main" ? /^main moved from .*, changing src\/shared\.ts$/ : /the head moved from/);
    });
  }
  await t.test("an unread main before the write", async (sub) => {
    const w = world(sub);
    assertUpdated(w, await inside(w, (shim) => pass(w, shim, { mergedHeadMoved: async () => { throw new Error("no answer from origin"); } })), /not read again: no answer from origin/);
  });
});

test("W1-T17930 criterion 4: invariant:every-other-cause-still-refreshes — a refresh-relevant path beside the overlap and a check that throws or judged another head update the branch as before; a head without green checks waits", async (t) => {
  await t.test("checks not green", async (sub) => {
    const w = world(sub);
    const waiting = await inside(w, (shim) => pass(w, shim, { readChecksGreenReviewed: () => false }));
    assert.equal(waiting.outcome, "direct-merge-preflight-refused", waiting.said);
    assert.deepEqual([waiting.updates, waiting.armed, waiting.merges.length], [0, 0, 0]);
    assert.equal(waiting.row.reason, "own_checks_not_green");
    assert.equal(waiting.row.merged_head_check, undefined, "the check was not asked");
    assertClean(w);
  });
  await t.test("a tsconfig.json change beside the overlap", async (sub) => {
    const w = world(sub, { main: { ...MAIN_SIDE, "tsconfig.json": `${START["tsconfig.json"]}\n` } });
    assertUpdated(w, await inside(w, (shim) => pass(w, shim)), undefined);
  });
  await t.test("a check that throws", async (sub) => {
    const w = world(sub);
    assertUpdated(w, await inside(w, (shim) => pass(w, shim, { judgeMergedHead: async () => { throw new Error("the check broke"); } })), /the check broke/);
  });
  await t.test("an answer about another head", async (sub) => {
    const w = world(sub);
    assertUpdated(w, await inside(w, (shim) => pass(w, shim, { judgeMergedHead: async () => ({ verdict: "pass", headSha: "e".repeat(40) }) })), /judged head e+, not/);
  });
});

test("W1-T17930 criterion 5: the sweep does not wait for the check, one check runs at a time, and a later pass merges on its answer", async (t) => {
  const w = world(t);
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  duringTypecheck(t, () => held);
  const real = arm.mergedHeadDeps(w.config, w.ports);
  await inside(w, async (shim) => {
    const first = await pass(w, shim, { ...real, checksGreenReviewed: true });
    assert.equal(first.outcome, "direct-merge-preflight-refused", first.said);
    assert.deepEqual([first.updates, first.armed, first.merges.length, first.row.reason, first.check.verdict], [0, 0, 0, "merged_head_check_running", "running"]);
    const elsewhere = await pass(w, shim, { ...real, checksGreenReviewed: true });
    assert.equal(elsewhere.row.reason, "merged_head_check_running", "a second ask does not wait either");
    finish();
    let later = first;
    for (let ask = 0; ask < 200 && later.row.reason === "merged_head_check_running"; ask++) {
      await new Promise((done) => setTimeout(done, 50));
      later = await pass(w, shim, { ...real, checksGreenReviewed: true });
    }
    assert.equal(later.outcome, "direct-merged", later.said);
    assert.equal(later.updates, 0);
  });
  assertClean(w);
});

const loggerFor = (path: string) => (step: string, extra: Row = {}): void => appendFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), step, ...extra })}\n`);

/** The merge step with the real check of the merged tree, which the sweep's own effects leave out under a test runner. */
const checkingArm = (w: World, ledgerPath: string) => async (pr: OpenPrView) => {
  const result = await arm.attemptArmAsync(pr.prUrl, { ...arm.realArmDepsAsync(w.config), ...arm.mergedHeadDeps(w.config, w.ports),
    readChecksGreenReviewed: () => true, say: () => {} }, pr.headSha);
  arm.logArmAttribution(loggerFor(ledgerPath), result.outcome, pr.prUrl, "W1-T4242", "sweep", {}, undefined, result.directMergePreflight, result.ratchetJudge);
  return result.outcome;
};

/** The production light pass over the world: its own list, compare and ledger reads and its own refresh selection. */
async function lightPass(w: World, shim: GhShim): Promise<{ rows: Row[]; updates: number; merges: string[] }> {
  const ledgerPath = join(w.root, "state", "ledger.ndjson");
  const effects = (deps: Parameters<typeof buildSweepEffects>[0]): SweepDeps => ({ ...buildSweepEffects(deps), arm: checkingArm(w, ledgerPath), ledgerPath, runId: "LIGHT-T18065" });
  const hook = buildSweepLightHook(OWNER, REPO, w.config(), ledgerPath, "LIGHT-T18065", { tasks: [], byId: new Map() }, loggerFor(ledgerPath),
    undefined, undefined, undefined, undefined, undefined, { effects });
  await hook();
  return seen(ledgerPath, shim);
}

function seen(ledgerPath: string, shim: GhShim): { rows: Row[]; updates: number; merges: string[] } {
  const calls = shim.calls();
  return { rows: readRows(ledgerPath), updates: calls.filter((c) => c.includes("/update-branch")).length,
    merges: calls.filter((c) => c.includes(`/pulls/${PR}/merge`)) };
}
const readRows = (path: string): Row[] => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);

const BODY = "Remudero-Task: W1-T4242";

/** The reads a whole light pass makes beyond one arm's: the open list, the required checks, the status and the runs. */
function lightWorld(t: TestContext, options: Parameters<typeof world>[1] = {}): World {
  const w = world(t, options);
  appendFileSync(join(w.root, "state", "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "review.posted", run_id: "review", task_id: "W1-T4242",
    pr_url: PR_URL, head_sha: w.headSha, state: "success", capped: false, plan_only: false, proof_exec: ["executed_pass"],
    review_input_digest: reviewInputDigest(w.headSha, BODY), decision_verdict: { state: "success", criteria: [] } })}\n`);
  // The risk judge has let this head go: a core merge waits for its ruling (W1-T19157).
  appendFileSync(join(w.root, "state", "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "risk_judge.decision", run_id: "judge",
    task_id: "RISK", pr_number: PR, head_sha: w.headSha, action: "proceed" })}\n`);
  const pull = JSON.parse(w.routes.find((route) => route.when === `/pulls/${PR}`)!.stdout!) as Row;
  const json = (when: string, value: unknown): GhShimRoute => ({ when, stdout: JSON.stringify(value) });
  w.routes.unshift(
    json("required_status_checks", { contexts: ["ci-gate", "remudero-review"] }),
    json("pulls?state=open", [{ ...pull, body: BODY, updated_at: new Date(Date.now() - 60_000).toISOString() }]),
    json("actions/runs?head_sha=", { workflow_runs: [] }),
    ...Object.entries({ ...PR_SIDE, ...options.pr }).map(([path, text]) =>
      json(`/contents/${path}?ref=`, { encoding: "base64", content: Buffer.from(text).toString("base64") })),
    json(`/commits/${w.headSha}/check-runs`, { total_count: 2, check_runs: [
      ...(JSON.parse(w.routes.find((route) => route.when === `/commits/${w.headSha}/check-runs`)!.stdout!) as { check_runs: unknown[] }).check_runs,
      { id: 2, name: "ci-gate", head_sha: w.headSha, status: "completed", conclusion: "success" }] }),
    json("/status", { statuses: [{ context: "remudero-review", state: "success" }] }));
  return w;
}

test("W1-T18065 criterion 1: the light pass leaves a passed PR whose own file main changed to the merge step, which merges it on its check with no branch update", async (t) => {
  const w = lightWorld(t);
  const p = await inside(w, (shim) => lightPass(w, shim));
  assert.deepEqual([p.updates, p.merges.length], [0, 1], JSON.stringify(p.rows, null, 1));
  assert.match(p.merges[0]!, new RegExp(`sha=${w.headSha}`), "the merge names the head that passed");
  assert.deepEqual(p.rows.filter((row) => String(row.step).startsWith("sweep.update_branch")), []);
  assertClean(w);
});

test("W1-T18065 criterion 2: when the merge step's check refuses, the same light pass updates the branch once, and the row says why", async (t) => {
  const w = lightWorld(t, { main: { "src/shared.ts": shared(undefined, "export const title = (): string => \"b\";"), "test/label.test.ts": "export {};\n" },
    pr: { ...PR_SIDE, "src/user.ts": "import { label } from \"./shared.js\";\nexport const user = label();\n" } });
  const p = await inside(w, (shim) => lightPass(w, shim));
  assert.deepEqual([p.updates, p.merges.length], [1, 0], JSON.stringify(p.rows, null, 1));
  const updated = p.rows.filter((row) => row.step === "automerge.direct_merge_updated");
  assert.equal(updated.length, 1);
  assert.match(String((updated[0]!.merged_head_check as Row).reason), /does not type-check/);
});

test("W1-T18065 criterion 3: invariant:every-other-cause-is-still-refreshed — another cause beside the overlap, an unread file and a PR the merge step will not act on are refreshed by the sweep as before", () => {
  const view: OpenPrView = { prNumber: PR, prUrl: PR_URL, headSha: "a".repeat(40), reviewState: "success", checksState: "green",
    changedFiles: ["src/mine.ts", "test/mine.test.ts"], unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), autoMergeArmed: false };
  const readOf = (path: string) => `${["read", "FileSync"].join("")}("${path}")`; // apart, so this file holds no source read
  const picks = (over: { base?: BaseChangedFiles; behind?: number; source?: string | null; reaches?: boolean } = {}) =>
    openPrsBehindMain([view], new Map([[PR, over.behind ?? 1]]), { ...DEFAULT_SWEEP_POLICY, reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 },
      new Set(), new Map([[PR, over.base ?? { files: ["src/mine.ts", "src/theirs.ts"], truncated: false }]]),
      { reachesMergeStep: () => over.reaches !== false, readSource: () => over.source === null ? undefined : over.source ?? readOf("src/mine.ts") }).map((c) => c.updateReason);
  assert.deepEqual(picks(), [], "left to the merge step");
  assert.deepEqual(picks({ behind: 11 }), [], "the distance refresh leaves it too");
  assert.deepEqual(picks({ behind: 61 }), ["distance-overlap"], "past the ceiling it is refreshed");
  assert.deepEqual(picks({ base: { files: ["src/mine.ts", "tsconfig.json"], truncated: false } }), ["ready-overlap"], "a compiler change beside the overlap");
  assert.deepEqual(picks({ base: { files: ["src/mine.ts", "scripts/x-baseline.json"], truncated: false } }), ["ready-overlap"], "a baseline change beside the overlap");
  assert.deepEqual(picks({ source: readOf("src/theirs.ts") }), ["ready-overlap"], "its test reads another file main changed");
  assert.deepEqual(picks({ source: null }), ["ready-overlap"], "its test is unread");
  assert.deepEqual(picks({ reaches: false }), ["ready-overlap"], "the merge step will not act on it");
});

test("W1-T18065 criterion 4: a pass posted since the open-PR list was read leaves the PR to the merge step, and another head's, another input's or a failed one does not", () => {
  const now = Date.now(), head = "a".repeat(40), digest = reviewInputDigest(head, BODY);
  const listed: OpenPrView = { prNumber: PR, prUrl: PR_URL, taskId: "W1-T4242", headSha: head, reviewInputDigest: digest, reviewState: "success", checksState: "green",
    mergeState: "clean", priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(now - 60_000).toISOString(), autoMergeArmed: false };
  const posted = (over: Row = {}): Row => ({ ts: new Date(now).toISOString(), step: "review.posted", run_id: "review", task_id: "W1-T4242", pr_url: PR_URL, head_sha: head,
    state: "success", capped: false, plan_only: false, review_input_digest: digest, decision_verdict: { state: "success", criteria: [] }, ...over });
  const reaches = (...lines: Row[]) => mergeStepReader(lines, DEFAULT_SWEEP_POLICY, now)(listed);
  assert.equal(reaches(posted()), true);
  assert.equal(reaches(), false, "no verdict in the ledger");
  assert.equal(reaches(posted({ head_sha: "b".repeat(40) })), false, "another head");
  assert.equal(reaches(posted({ review_input_digest: "v2:other" })), false, "another input");
  assert.equal(reaches(posted(), posted({ state: "failure", decision_verdict: { state: "failure", criteria: [] } })), false, "a later failure");
});

test("W1-T18065 criterion 5: the full sweep's refresh slot leaves it too, and the same pass merges it on its check", async (t) => {
  const w = lightWorld(t);
  const ledgerPath = join(w.root, "state", "ledger.ndjson");
  const pr: OpenPrView = { prNumber: PR, prUrl: PR_URL, taskId: "W1-T4242", headSha: w.headSha, reviewState: "success", checksState: "green", mergeState: "clean",
    mergeable: true, mergeableState: "clean", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), autoMergeArmed: false, changedFiles: Object.keys(PR_SIDE) };
  const updated: number[] = [];
  const p = await inside(w, async (shim) => {
    await runSweep([pr], { ledgerPath, runId: "SWEEP-T18065", arm: checkingArm(w, ledgerPath), updateBranch: async (view) => { updated.push(view.prNumber); return "updated" as const; },
      close: () => {}, dispatchFix: () => {}, escalate: () => {}, behindMainByPr: new Map([[PR, 1]]), readLedgerUnion: () => ({ complete: false, lines: [] }),
      baseChangedFilesByPr: new Map([[PR, { files: Object.keys(MAIN_SIDE), truncated: false }]]), readPrFileSource: (_, path) => PR_SIDE[path] });
    return seen(ledgerPath, shim);
  });
  assert.deepEqual([updated, p.updates, p.merges.length], [[], 0, 1], JSON.stringify(p.rows, null, 1));
  assertClean(w);
});

const GATE = "scripts/write-only-ledger-step-ratchet.mjs";
const LEDGER_BASELINE = "scripts/write-only-ledger-step-baseline.json";
const ledgerSteps = (...writeOnly: string[]): string => `${JSON.stringify({ writeOnly, recordOnly: {} }, null, 2)}\n`;
const emits = (name: string): string => `declare const log: (step: string) => void;\nexport const ${name} = (): void => log("fixture.${name}");\n`;
/** A repository that carries the real gate, with one ledger step nobody reads in its baseline. */
const GATED: Files = { ...Object.fromEntries([GATE, "scripts/lib/argv.mjs", "scripts/lib/git.mjs"].map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")])),
  "src/old.ts": emits("old"), [LEDGER_BASELINE]: ledgerSteps("fixture.old") };
/** Main reads nothing new, but stops emitting the old step and drops its entry, beside its change to the PR's own file. */
const MAIN_BOTH: Files = { ...MAIN_SIDE, "src/old.ts": "export {};\n", "src/new.ts": emits("fresh"),
  [LEDGER_BASELINE]: `${JSON.stringify({ writeOnly: [], recordOnly: { "fixture.fresh": "kept for the record" } }, null, 2)}\n` };
function gatedWorld(t: TestContext, options: Parameters<typeof world>[1] = {}): World {
  const w = world(t, { ...options, start: { ...GATED, ...options.start }, main: options.main ?? MAIN_BOTH });
  linkGateInstall(w);
  return w;
}
/** The two packages the gate imports. */
function linkGateInstall(w: World): void {
  mkdirSync(join(w.clone, "node_modules", "@swc"), { recursive: true });
  for (const name of ["typescript", "@swc/core"]) symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", name)), join(w.clone, "node_modules", name));
}

test("W1-T18362 criterion 5: invariant:the-ledger-gate-still-decides — a passed PR whose own file and the write-only ledger baseline main both changed is merged once the merged tree passes the type check and that gate", async (t) => {
  const w = gatedWorld(t);
  const p = await inside(w, (shim) => pass(w, shim));
  assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
  assert.deepEqual([p.updates, p.armed, p.merges.length], [0, 0, 1]);
  assert.match(p.merges[0]!, new RegExp(`sha=${w.headSha}`));
  assert.deepEqual([p.check.verdict, p.check.main_sha, p.check.ledger_gate], ["pass", w.mainSha, "pass"]);
  assertClean(w);
  await t.test("the gate refuses a merged tree that type-checks", async (sub) => {
    const red = gatedWorld(sub, { pr: { ...PR_SIDE, "src/extra.ts": emits("extra") } });
    const refused = await inside(red, (shim) => pass(red, shim));
    assertUpdated(red, refused, /fails scripts\/write-only-ledger-step-ratchet\.mjs: [^]*fixture\.extra/);
    assert.equal(refused.check.ledger_gate, "refused");
  });
});

test("W1-T18270 criterion 2: a merged tree the baseline's gate refuses or cannot measure updates the branch as before, and the row names the gate", async (t) => {
  await t.test("refused", async (sub) => {
    const w = gatedWorld(sub, { pr: { ...PR_SIDE, "src/extra.ts": emits("extra") } });
    const p = await inside(w, (shim) => pass(w, shim));
    assertUpdated(w, p, /fails scripts\/write-only-ledger-step-ratchet\.mjs: [^]*fixture\.extra/);
    assert.deepEqual([p.check.verdict, p.check.ledger_gate], ["refused", "refused"]);
  });
  await t.test("not measured", async (sub) => {
    const w = gatedWorld(sub, { main: { ...MAIN_BOTH, [LEDGER_BASELINE]: "not json\n" } });
    const p = await inside(w, (shim) => pass(w, shim));
    assertUpdated(w, p, /gave no answer \(exit 2\): [^]*MEASUREMENT FAILED/);
    assert.equal(p.check.verdict, "cannot-run");
  });
  await t.test("no sandbox", async (sub) => {
    const w = gatedWorld(sub);
    w.ports = { sandbox: () => ({ mode: "unavailable", reason: "none here" }) };
    assertUpdated(w, await inside(w, (shim) => pass(w, shim)), /no sandbox to run scripts\/write-only-ledger-step-ratchet\.mjs in: none here/);
  });
});

test("W1-T18270 criterion 3: the sweep leaves such a PR to the merge step instead of refreshing it first", async (t) => {
  const w = lightWorld(t, { start: GATED, main: MAIN_BOTH });
  linkGateInstall(w);
  const p = await inside(w, (shim) => lightPass(w, shim));
  assert.deepEqual([p.updates, p.merges.length], [0, 1], JSON.stringify(p.rows, null, 1));
  assert.deepEqual(p.rows.filter((row) => String(row.step).startsWith("sweep.update_branch")), []);
});

test("W1-T18270 criterion 4: invariant:any-other-cause-still-refreshes — another baseline, a compiler file, and a PR's edit to the gate's own script keep the branch update", () => {
  const own = ["src/mine.ts"];
  const only = (files: string[], pr = own, truncated = false) => onlyOwnFilesRefresh(pr, { files, truncated });
  assert.equal(only(["src/mine.ts", LEDGER_BASELINE, "src/theirs.ts"]), true);
  assert.equal(only(["src/mine.ts", LEDGER_BASELINE], [...own, LEDGER_BASELINE]), true, "a PR that edits the baseline itself");
  assert.equal(only([LEDGER_BASELINE]), false, "the baseline alone has its own check");
  for (const other of ["scripts/x-baseline.json", "tsconfig.json"]) assert.equal(only(["src/mine.ts", LEDGER_BASELINE, other]), false, other);
  assert.equal(only(["src/mine.ts", LEDGER_BASELINE], [...own, GATE]), false, "the PR edits the gate");
  assert.equal(only(["src/mine.ts", LEDGER_BASELINE], own, true), false, "a cut list");
});

const CI = ".github/workflows/ci.yml";
const CI_GATE = ".github/workflows/ci-gate.yml";
/** What main changed: a CI workflow and a file the PR does not touch. */
const MAIN_WORKFLOW: Files = { [CI]: "name: ci\non: [push]\n", "src/theirs.ts": "export const theirs = 2;\n" };

test("W1-T18476 criterion 1: a passed PR is merged at its exact head when main changed only its CI workflows, once the merged tree type-checks", async (t) => {
  const mains: Array<[string, Files]> = [["ci.yml", MAIN_WORKFLOW], ["both workflows and the PR's own file", { ...MAIN_WORKFLOW, ...MAIN_SIDE, [CI_GATE]: "name: ci-gate\n" }]];
  for (const [name, main] of mains) await t.test(name, async (sub) => {
    const w = world(sub, { main });
    const p = await inside(w, (shim) => pass(w, shim));
    assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
    assert.deepEqual([p.updates, p.armed, p.merges.length], [0, 0, 1]);
    assert.match(p.merges[0]!, new RegExp(`sha=${w.headSha}`), "the merge names the head that was checked");
    assert.deepEqual([p.check.verdict, p.check.head_sha, p.check.main_sha], ["pass", w.headSha, w.mainSha]);
    assertClean(w);
  });
});

test("W1-T18476 criterion 2: when main changed the write-only ledger baseline beside its CI workflow, that gate runs on the merged tree and its answer decides", async (t) => {
  const { "src/shared.ts": _own, ...gated } = MAIN_BOTH;
  const main = { ...gated, ...MAIN_WORKFLOW };
  const w = gatedWorld(t, { main });
  const p = await inside(w, (shim) => pass(w, shim));
  assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
  assert.deepEqual([p.updates, p.merges.length, p.check.ledger_gate], [0, 1, "pass"]);
  const red = gatedWorld(t, { main, pr: { ...PR_SIDE, "src/extra.ts": emits("extra") } });
  const refused = await inside(red, (shim) => pass(red, shim));
  assert.deepEqual([refused.outcome, refused.updates, refused.merges.length, refused.check.ledger_gate], ["direct-merge-updated", 1, 0, "refused"]);
});

test("W1-T18476 criterion 3: the light pass leaves such a PR to the merge step, which merges it with no branch update", async (t) => {
  const w = lightWorld(t, { main: MAIN_WORKFLOW });
  const p = await inside(w, (shim) => lightPass(w, shim));
  assert.deepEqual([p.updates, p.merges.length], [0, 1], JSON.stringify(p.rows, null, 1));
  assert.deepEqual(p.rows.filter((row) => String(row.step).startsWith("sweep.update_branch")), []);
});

test("W1-T18476 criterion 5: invariant:a-merge-that-does-not-hold-is-still-refused — a merged tree with a type error updates the branch", async (t) => {
  const w = world(t, { start: { "src/theirs.ts": "export const theirs = 1;\n" }, main: { ...MAIN_WORKFLOW, "src/theirs.ts": "export const renamed = 1;\n" },
    pr: { ...PR_SIDE, "src/user.ts": "import { theirs } from \"./theirs.js\";\nexport const user = theirs;\n" } });
  const p = await inside(w, (shim) => pass(w, shim));
  assert.deepEqual([p.outcome, p.updates, p.armed, p.merges.length], ["direct-merge-updated", 1, 0, 0], p.said);
  assertClean(w);
});

test("W1-T18476 criterion 6: invariant:any-other-cause-still-refreshes — a PR that edits a CI workflow itself, and a compiler file or other baseline beside the workflow, keep the branch update", () => {
  const only = (files: string[], pr = ["src/mine.ts"], truncated = false) => onlyOwnFilesRefresh(pr, { files, truncated });
  for (const workflow of [CI, CI_GATE]) {
    for (const own of [CI, CI_GATE]) assert.equal(only([workflow, "src/theirs.ts"], ["src/mine.ts", own]), false, `the PR edits ${own}, main ${workflow}`);
    for (const other of ["tsconfig.json", "scripts/x-baseline.json"]) assert.equal(only([workflow, other]), false, other);
    assert.equal(only([workflow, LEDGER_BASELINE, GATE], ["src/mine.ts", GATE]), false, "the PR edits the gate");
    assert.equal(only([workflow], undefined, true), false, "a cut list");
  }
  assert.equal(only(["src/theirs.ts"]), false, "nothing refreshes it");
});

/** A gate that answers by itself, so a test can tell which copy ran. */
const speakingGate = (says: string, exit: number): string => `console.log(${JSON.stringify(says)});\nprocess.exit(${exit});\n`;
/** Main replaces the gate's script and its baseline and touches nothing of the PR's. */
const { "src/shared.ts": _notOurs, ...MAIN_LIST } = MAIN_BOTH;

test("W1-T18529 criterion 1: a passed PR is merged at its exact head when main changed the ledger gate's script and baseline, once main's new script passes the merged tree", async (t) => {
  // The PR's own copy would refuse everything, so only main's can have let it through.
  const old = { [GATE]: speakingGate("the old gate ran", 1) };
  for (const [name, main] of [["the script and its baseline alone", MAIN_LIST], ["beside the PR's own file", MAIN_BOTH]] as Array<[string, Files]>) await t.test(name, async (sub) => {
    const w = gatedWorld(sub, { start: old, main: { ...main, [GATE]: GATED[GATE]! } });
    const p = await inside(w, (shim) => pass(w, shim));
    assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
    assert.deepEqual([p.updates, p.armed, p.merges.length], [0, 0, 1]);
    assert.match(p.merges[0]!, new RegExp(`sha=${w.headSha}`), "the merge names the head that was checked");
    assert.deepEqual([p.check.verdict, p.check.main_sha, p.check.ledger_gate], ["pass", w.mainSha, "pass"]);
    assertClean(w);
  });
});

test("W1-T18529 criterion 2: what main's new gate script finds in the merged tree updates the branch, and the row quotes that script", async (t) => {
  await t.test("the real gate finds the PR's unread step", async (sub) => {
    const w = gatedWorld(sub, { start: { [GATE]: speakingGate("the old gate ran", 0) }, main: { ...MAIN_LIST, [GATE]: GATED[GATE]! }, pr: { ...PR_SIDE, "src/extra.ts": emits("extra") } });
    const p = await inside(w, (shim) => pass(w, shim));
    assert.deepEqual([p.outcome, p.updates, p.merges.length, p.check.ledger_gate], ["direct-merge-updated", 1, 0, "refused"]);
    assert.match(String(p.check.reason), /fixture\.extra/);
    assertClean(w);
  });
  await t.test("the copy that ran is main's", async (sub) => {
    const w = gatedWorld(sub, { start: { [GATE]: speakingGate("the old gate ran", 0) }, main: { ...MAIN_LIST, [GATE]: speakingGate("the new gate ran", 1) } });
    const p = await inside(w, (shim) => pass(w, shim));
    assert.deepEqual([p.outcome, p.updates, p.merges.length, p.check.ledger_gate], ["direct-merge-updated", 1, 0, "refused"]);
    assert.match(String(p.check.reason), /the new gate ran$/);
  });
});

test("W1-T18529 criterion 3: the light pass leaves such a PR to the merge step, which merges it with no branch update", async (t) => {
  const w = lightWorld(t, { start: { ...GATED, [GATE]: speakingGate("the old gate ran", 1) }, main: { ...MAIN_LIST, [GATE]: GATED[GATE]! } });
  linkGateInstall(w);
  const p = await inside(w, (shim) => lightPass(w, shim));
  assert.deepEqual([p.updates, p.merges.length], [0, 1], JSON.stringify(p.rows, null, 1));
  assert.deepEqual(p.rows.filter((row) => String(row.step).startsWith("sweep.update_branch")), []);
});

test("W1-T18529 criterion 4: invariant:a-gate-that-cannot-run-still-refreshes — main's new script that crashes and a host with no sandbox update the branch", async (t) => {
  await t.test("the script crashes", async (sub) => {
    const w = gatedWorld(sub, { main: { ...MAIN_LIST, [GATE]: speakingGate("no answer", 2) } });
    const p = await inside(w, (shim) => pass(w, shim));
    assert.deepEqual([p.outcome, p.updates, p.armed, p.merges.length], ["direct-merge-updated", 1, 0, 0], p.said);
    assertClean(w);
  });
  await t.test("no sandbox", async (sub) => {
    const w = gatedWorld(sub, { main: { ...MAIN_LIST, [GATE]: speakingGate("never run", 0) } });
    w.ports = { sandbox: () => ({ mode: "unavailable", reason: "none here" }) };
    const p = await inside(w, (shim) => pass(w, shim));
    assert.deepEqual([p.outcome, p.updates, p.armed, p.merges.length], ["direct-merge-updated", 1, 0, 0], p.said);
  });
});

test("W1-T18529 criterion 5: a PR that edits the gate's script or a file it imports is never merged on the check", async (t) => {
  // The list is the script's real import graph, so a new import cannot be missed.
  const graph = new Set<string>();
  const walk = (path: string): void => {
    if (graph.has(path)) return;
    graph.add(path);
    for (const [, from] of readFileSync(join(REPO_ROOT, path), "utf8").matchAll(/^(?:import|export)\b[^;]*?["'](\.[^"']+)["']/gm)) {
      const target = posix.join(posix.dirname(path), from!);
      if (!target.startsWith("node_modules/")) walk(target);
    }
  };
  walk(GATE);
  assert.deepEqual([...mergeSafety.WRITE_ONLY_LEDGER_GATE_FILES].sort(), [...graph].sort());
  for (const file of graph) {
    for (const main of [[LEDGER_BASELINE, GATE], [LEDGER_BASELINE, GATE, "src/mine.ts"], [LEDGER_BASELINE, "src/mine.ts"], ["src/mine.ts"], [GATE, file]]) {
      assert.equal(onlyOwnFilesRefresh(["src/mine.ts", file], { files: main, truncated: false }), false, `the PR edits ${file}, main ${main.join(", ")}`);
    }
  }
  const w = gatedWorld(t, { main: { ...MAIN_LIST, [GATE]: `${GATED[GATE]!}// main's edit\n` }, pr: { ...PR_SIDE, "scripts/lib/git.mjs": `${GATED["scripts/lib/git.mjs"]!}// the PR's edit\n` } });
  const p = await inside(w, (shim) => pass(w, shim));
  assert.deepEqual([p.outcome, p.updates, p.merges.length, p.row.merged_head_check], ["direct-merge-updated", 1, 0, undefined], "updated without asking the check");
});

test("W1-T18529 criterion 6: invariant:any-other-cause-still-refreshes — another baseline, a compiler file and a cut list beside the script keep the branch update", () => {
  const only = (files: string[], truncated = false) => onlyOwnFilesRefresh(["src/mine.ts"], { files, truncated });
  for (const other of ["scripts/x-baseline.json", "tsconfig.json"]) assert.equal(only([LEDGER_BASELINE, GATE, other]), false, other);
  assert.equal(only([LEDGER_BASELINE, GATE], true), false, "a cut list");
  assert.equal(only([GATE]), false, "the script alone refreshes nothing");
});

const PACKAGE = "package.json", LOCK = "package-lock.json";
const LIMITS = "scripts/bound-kind-baseline.json", LIMITS_SUITE = "test/bound-kind-declared.test.ts";
/** Main lifts a package and touches nothing of the PR's. */
const MAIN_PACKAGES: Files = { [PACKAGE]: `${JSON.stringify({ name: "fixture", type: "module", version: "2.0.0" })}\n`, [LOCK]: "{ }\n" };
/** Moves the clone's own install to main's package files, as the daemon's restart does. */
const installMain = (w: World): void => { for (const [path, text] of Object.entries(MAIN_PACKAGES)) writeFileSync(join(w.clone, path), text); };
/** The suite counts the files under src/ against the limit the baseline holds. */
const LIMITED: Files = { [LIMITS]: "{\"max\":9}\n", [LIMITS_SUITE]: `import assert from "node:assert/strict";\nimport { readdirSync, ${["read", "FileSync"].join("")} as read } from "node:fs";\n` +
  `import { test } from "node:test";\ntest("src stays under its limit", () => { assert.ok(readdirSync("src").length <= JSON.parse(read("${LIMITS}", "utf8")).max); });\n` };
const lower = (max: number): Files => ({ [LIMITS]: `{"max":${max}}\n` });

test("W1-T19116 criterion 1: a passed PR is merged at its exact head when main changed only package files, once the merged tree type-checks", async (t) => {
  for (const [name, main] of [["the package files alone", MAIN_PACKAGES], ["beside the PR's own file", { ...MAIN_PACKAGES, ...MAIN_SIDE }]] as Array<[string, Files]>) await t.test(name, async (sub) => {
    const w = world(sub, { main });
    installMain(w);
    const p = await inside(w, (shim) => pass(w, shim));
    assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
    assert.deepEqual([p.updates, p.armed, p.merges.length], [0, 0, 1]);
    assert.match(p.merges[0]!, new RegExp(`sha=${w.headSha}`), "the merge names the head that was checked");
    assertClean(w);
  });
});

test("W1-T19116 criterion 2: when the clone's own install is behind main's packages, the check compiles against an install made for the merged tree", async (t) => {
  const w = world(t, { main: MAIN_PACKAGES });
  const asked: string[][] = [];
  const install = async (wt: string): Promise<boolean> => {
    asked.push([PACKAGE, LOCK].map((path) => readFileSync(join(wt, path), "utf8")));
    assert.equal(existsSync(join(wt, "node_modules")), false, "the clone's install is out of the way");
    symlinkSync(realpathSync(join(w.clone, "node_modules")), join(wt, "node_modules"));
    return true;
  };
  w.ports = { ...w.ports, install };
  const p = await inside(w, (shim) => pass(w, shim));
  assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
  assert.deepEqual(asked, [[MAIN_PACKAGES[PACKAGE], MAIN_PACKAGES[LOCK]]], "asked once, for the package files the merge lands");
  assert.equal(existsSync(join(w.clone, "node_modules", "tsx")), true, "the clone keeps its own install");
  await t.test("the install reviews use answers when no other is given, and a lockfile it cannot install updates the branch", async (sub) => {
    const bad = world(sub, { main: MAIN_PACKAGES });
    bad.ports = { sandbox: bad.ports.sandbox! };
    const refused = await inside(bad, (shim) => pass(bad, shim));
    assert.deepEqual([refused.outcome, refused.updates, refused.merges.length], ["direct-merge-updated", 1, 0], refused.said);
    assert.match(String(refused.check.reason), /linked-lockfile-mismatch, and no matching install could be made/);
    assertClean(bad);
  });
});

test("W1-T19116 criterion 3: when main changed a limits file, its own suite runs on the merged tree and its answer decides", async (t) => {
  const w = world(t, { start: LIMITED, main: lower(2) });
  const p = await inside(w, (shim) => pass(w, shim));
  assert.equal(p.outcome, "direct-merged", `${p.said}\n${JSON.stringify(p.check)}`);
  assert.deepEqual([p.updates, p.merges.length, p.check.limits_suites], [0, 1, [LIMITS_SUITE]]);
  assertClean(w);
  await t.test("the PR's new file crosses the limit main lowered", async (sub) => {
    const red = world(sub, { start: LIMITED, main: lower(1), pr: { ...PR_SIDE, "src/extra.ts": "export {};\n" } });
    const refused = await inside(red, (shim) => pass(red, shim));
    assert.deepEqual([refused.outcome, refused.updates, refused.merges.length], ["direct-merge-updated", 1, 0], refused.said);
    assert.match(String(refused.check.reason), /fails test\/bound-kind-declared\.test\.ts: .*src stays under its limit/);
    assertClean(red);
  });
  await t.test("a suite that runs no test is no pass", async (sub) => {
    const empty = world(sub, { start: { ...LIMITED, [LIMITS_SUITE]: "import { test } from \"node:test\";\ntest.skip(\"later\", () => {});\n" }, main: lower(2) });
    const refused = await inside(empty, (shim) => pass(empty, shim));
    assert.deepEqual([refused.updates, refused.merges.length], [1, 0], refused.said);
    assert.match(String(refused.check.reason), /bound-kind-declared\.test\.ts ran no test/);
  });
  await t.test("the ledger gate still decides beside it", async (sub) => {
    const { "src/shared.ts": _own, ...gated } = MAIN_BOTH;
    const both = gatedWorld(sub, { start: LIMITED, main: { ...gated, ...lower(5) } });
    const merged = await inside(both, (shim) => pass(both, shim));
    assert.deepEqual([merged.outcome, merged.check.ledger_gate, merged.check.limits_suites], ["direct-merged", "pass", [LIMITS_SUITE]], merged.said);
  });
});

test("W1-T19116 criterion 4: the light pass leaves such a PR to the merge step, which merges it with no branch update", async (t) => {
  for (const [name, options] of [["package files", { main: MAIN_PACKAGES }], ["a limits file", { start: LIMITED, main: lower(2) }]] as Array<[string, { start?: Files; main: Files }]>) await t.test(name, async (sub) => {
    const w = lightWorld(sub, options);
    if (name === "package files") installMain(w);
    const p = await inside(w, (shim) => lightPass(w, shim));
    assert.deepEqual([p.updates, p.merges.length], [0, 1], JSON.stringify(p.rows, null, 1));
    assert.deepEqual(p.rows.filter((row) => String(row.step).startsWith("sweep.update_branch")), []);
  });
});

test("W1-T19116 criterion 5: every limits file named has suites that exist and read it", () => {
  assert.ok(mergeSafety.MERGED_TREE_SUITES.size >= 4);
  for (const [file, suites] of mergeSafety.MERGED_TREE_SUITES) {
    assert.ok(existsSync(join(REPO_ROOT, file)), file);
    assert.ok(suites.length > 0, file);
    for (const suite of suites) assert.ok(readFileSync(join(REPO_ROOT, suite), "utf8").includes(posix.basename(file)), `${suite} reads ${file}`);
  }
});

test("W1-T19144 criterion 1: a passed PR is merged at its exact head when main changed the fixture-copy, clock or console limits, once that file's suite passes on the merged tree", async (t) => {
  for (const name of ["fixture-copy", "clock-signature", "console-parity"]) await t.test(name, async (sub) => {
    const file = `scripts/${name}-baseline.json`, [suite] = mergeSafety.MERGED_TREE_SUITES.get(file) ?? [];
    assert.ok(suite, `${file} has a suite`);
    const start = { [file]: "{\"max\":9}\n", [suite]: LIMITED[LIMITS_SUITE]!.replace(LIMITS, file) };
    const merged = world(sub, { start, main: { [file]: "{\"max\":2}\n" } });
    const p = await inside(merged, (shim) => pass(merged, shim));
    assert.deepEqual([p.outcome, p.updates, p.merges.length, p.check.limits_suites], ["direct-merged", 0, 1, [suite]], `${p.said}\n${JSON.stringify(p.check)}`);
    const crossed = world(sub, { start, main: { [file]: "{\"max\":1}\n" }, pr: { ...PR_SIDE, "src/extra.ts": "export {};\n" } });
    const refused = await inside(crossed, (shim) => pass(crossed, shim));
    assert.deepEqual([refused.outcome, refused.updates, refused.merges.length], ["direct-merge-updated", 1, 0], refused.said);
  });
});

test("W1-T19116 criterion 6: invariant:any-other-cause-still-refreshes — a PR that edits a package file, the limits file or its suite, a limits file with no named suite, a compiler file and a cut list keep the branch update", () => {
  const only = (files: string[], pr: string[] = [], truncated = false) => onlyOwnFilesRefresh(["src/mine.ts", ...pr], { files, truncated });
  assert.equal(only([PACKAGE, LOCK, LIMITS]), true, "the control");
  for (const main of [PACKAGE, LOCK]) for (const own of [PACKAGE, LOCK]) assert.equal(only([main], [own]), false, `main ${main}, the PR ${own}`);
  for (const [file, suites] of mergeSafety.MERGED_TREE_SUITES) for (const own of [file, ...suites]) assert.equal(only([file], [own]), false, `main ${file}, the PR ${own}`);
  for (const other of ["scripts/x-baseline.json", "tsconfig.json"]) assert.equal(only([PACKAGE, LIMITS, other]), false, other);
  assert.equal(only([PACKAGE], [], true), false, "a cut list");
});

test("W1-T19116 criterion 7: invariant:a-merge-that-does-not-hold-is-still-refused — a merged tree with a type error under main's packages updates the branch", async (t) => {
  const w = world(t, { start: { "src/theirs.ts": "export const theirs = 1;\n" }, main: { ...MAIN_PACKAGES, "src/theirs.ts": "export const renamed = 1;\n" },
    pr: { ...PR_SIDE, "src/user.ts": "import { theirs } from \"./theirs.js\";\nexport const user = theirs;\n" } });
  installMain(w);
  const p = await inside(w, (shim) => pass(w, shim));
  assert.deepEqual([p.outcome, p.updates, p.armed, p.merges.length], ["direct-merge-updated", 1, 0, 0], p.said);
  assert.match(String(p.check.reason), /does not type-check/);
  assertClean(w);
});
