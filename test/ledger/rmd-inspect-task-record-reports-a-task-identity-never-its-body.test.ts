import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { dispatchReadOnlyInspection, readOnlyInspectionCommand } from "#src/lib/read-only-inspection.js";
import { opsCatalogBlobCacheDir, readOpsCatalogSnapshotAsync } from "#src/lib/ops-catalog-source.js";
import { gitBlobSha } from "#src/lib/plan-shard-repair.js";
import { loadPublicPlanWithDeferredDependencies } from "#src/lib/task-lookup.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const taskPlan = { monolith: "tasks.yaml", readPublic: loadPublicPlanWithDeferredDependencies };
const ID = "W1-T900000";
const REPOSITORY = "fixture-private/catalog";
const task = `- id: ${ID}
  title: Private lookup fixture
  repo: remudero
  depends_on: []
  type: implement
  risk: low
  verify: auto
  files: [src/fixture.ts]
  design: Private canonical design
  acceptance:
    - claim: canonical private criterion
      proof: "grep: lookup-fixture in src/fixture.ts"
`;
const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const PLAN = "c".repeat(40);
const BLOB = gitBlobSha(task);
const API = "repos/" + REPOSITORY;
const fixtureResponses = new Map<string, unknown>([
  [API, { id: 42, full_name: REPOSITORY, default_branch: "private-ref" }],
  [API + "/git/ref/heads/private-ref", { object: { type: "commit", sha: COMMIT } }],
  [API + "/git/commits/" + COMMIT, { sha: COMMIT, tree: { sha: TREE } }],
  [API + "/git/trees/" + TREE, { sha: TREE, truncated: false, tree: [{ path: "plan", sha: PLAN, type: "tree", mode: "040000" }] }],
  [API + "/git/trees/" + PLAN, { sha: PLAN, truncated: false, tree: [{ path: "tasks.yaml", sha: BLOB, type: "blob", mode: "100644" }] }],
  [API + "/git/blobs/" + BLOB, { sha: BLOB, encoding: "base64", size: Buffer.byteLength(task), content: Buffer.from(task).toString("base64") }],
]);

function fixture(t: TestContext, named = false) {
  const { dir } = ownedFixtureDir(t, "task-record");
  const state = join(dir, "state");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  mkdirSync(state);
  mkdirSync(home);
  mkdirSync(join(repo, "plan"), { recursive: true });
  writeFileSync(join(repo, "plan", "tasks.yaml"), "[]\n");
  if (named) writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: [] }));
  const shim = ghShim([...fixtureResponses].reverse().map(([path, response]) =>
    ({ when: "api " + path, stdout: JSON.stringify(response) })), { parent: dir });
  const overrides = {
    HOME: home, TMPDIR: dir, PATH: shim.dir + delimiter + process.env.PATH, RMD_ROOT: dir,
    XDG_CONFIG_HOME: join(home, ".config"), RMD_GH_CACHE_HOME: join(dir, "gh-cache"),
    GH_TOKEN: "", GITHUB_TOKEN: "", GH_APP_ID: "", GH_APP_PRIVATE_KEY: "", GH_APP_INSTALLATION_ID: "",
  };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "run-task.ts"), "inspect", ...args], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, ...overrides, TSX_DISABLE_CACHE: "1", NODE_V8_COVERAGE: "" },
  });
  const run = async (...args: string[]) => {
    const previous = Object.keys(overrides).map(key => [key, process.env[key]] as const);
    const stdout = t.mock.method(console, "log", () => {});
    const stderr = t.mock.method(console, "error", () => {});
    try {
      Object.assign(process.env, overrides);
      const status = await dispatchReadOnlyInspection(args, taskPlan);
      const output = (calls: ReadonlyArray<{ arguments: unknown[] }>) =>
        calls.map(call => call.arguments.join(" ") + "\n").join("");
      return { status, stdout: output(stdout.mock.calls), stderr: output(stderr.mock.calls) };
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      stdout.mock.restore();
      stderr.mock.restore();
    }
  };
  const taskArgs = ["--state-dir", state, "--repo-root", repo, "task-record", ID];
  return { dir, home, state, repo, shim, run, cli, taskArgs };
}

const opsIdentity = `outcome: found\ncatalog: ops\ncommit: ${COMMIT}\nrecord: tasks.yaml\n`;

test("test/ledger/rmd-inspect-task-record-reports-a-task-identity-never-its-body.test.ts", async t => {
  const f = fixture(t, true);
  const result = await f.run(...f.taskArgs);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, opsIdentity);
  assert.equal(result.stderr, "");
});

test("task-record help prints its usage and exits successfully", async t => {
  const f = fixture(t);
  const result = await f.run(...f.taskArgs, "--help");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "rmd inspect --state-dir <absolute-dir> --repo-root <absolute-dir> task-record <task-id>\n");
  assert.equal(result.stderr, "");
});

test("task-record forwards non-YAML warnings raised while reading the public plan", async t => {
  const f = fixture(t);
  const forwarded: unknown[][] = [];
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: unknown, ...options: unknown[]) => {
    forwarded.push([warning, ...options]);
  }) as typeof process.emitWarning;
  try {
    const planWithWarning = {
      ...taskPlan,
      readPublic(path: string) {
        process.emitWarning("inspection warning", { code: "INSPECTION_TEST" });
        return taskPlan.readPublic(path);
      },
    };
    const stdout = t.mock.method(console, "log", () => {});
    const stderr = t.mock.method(console, "error", () => {});
    try {
      const status = await dispatchReadOnlyInspection(f.taskArgs, planWithWarning);
      assert.equal(status, 1);
      assert.deepEqual(forwarded, [["inspection warning", { code: "INSPECTION_TEST" }]]);
      assert.equal(stdout.mock.calls.map(call => call.arguments.join(" ") + "\n").join(""), "outcome: absent\nscope: no secondary catalog configured; not evidence of catalog absence\n");
      assert.equal(stderr.mock.calls.length, 0);
    } finally {
      stdout.mock.restore();
      stderr.mock.restore();
    }
  } finally {
    process.emitWarning = originalEmitWarning;
  }
});

test("W1-T18480 criterion 2: an off destination reads absent with its scope stated, never as catalog absence", async t => {
  const f = fixture(t);
  const result = await f.run(...f.taskArgs);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "outcome: absent\nscope: no secondary catalog configured; not evidence of catalog absence\n");
  assert.equal(result.stderr, "");
  assert.deepEqual(f.shim.calls(), []);
  writeFileSync(join(f.repo, "plan", "tasks.yaml"), task.replace("title: ", "title: !fixture "));
  const publicHit = await f.run(...f.taskArgs);
  assert.deepEqual(publicHit, { status: 0, stdout: "outcome: found\ncatalog: public\nrecord: plan/tasks.yaml\n", stderr: "" });
  assert.deepEqual(f.shim.calls(), []);
});

test("W1-T18480 criterion 3: an unreadable catalog exits 1 with its reason and is never printed as absent", async t => {
  const f = fixture(t, true);
  f.shim.addRoute({ when: API, stderr: "private transport diagnostic", exit: 1 });
  const result = await f.run(...f.taskArgs);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "outcome: unreadable\nreason: ops-unreadable\n");
  assert.equal(result.stderr, "");

  writeFileSync(join(f.repo, "plan", "tasks.yaml"), "private invalid plan");
  const publicFailure = await f.run(...f.taskArgs);
  assert.equal(publicFailure.status, 1);
  assert.equal(publicFailure.stdout, "outcome: unreadable\nreason: public-plan-error\n");
  assert.equal(publicFailure.stderr, "");
});

test("W1-T18480 criterion 4: a last-good hit is labelled with its refusal and snapshot age", async t => {
  const f = fixture(t, true);
  const target = { repository: REPOSITORY };
  const seeded = await readOpsCatalogSnapshotAsync(target, async path => fixtureResponses.get(path), { stateDir: f.state });
  assert.equal(seeded.outcome, "ok");
  const fresh = await f.run(...f.taskArgs);
  assert.deepEqual(fresh, { status: 0, stdout: opsIdentity, stderr: "" });
  assert.ok(f.shim.calls().some(call => call.includes("/git/ref/heads/private-ref")));
  assert.ok(f.shim.calls().every(call => !call.includes("/git/blobs/")), "uses the verified cached blob");
  f.shim.addRoute({ when: API, stderr: "private transport diagnostic", exit: 1 });
  const result = await f.run(...f.taskArgs);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout.slice(opsIdentity.length), /^lastGood: refusal ops-unreadable, snapshot age \d+ms\n$/);
  assert.equal(result.stdout.slice(0, opsIdentity.length), opsIdentity);
  assert.equal(result.stderr, "");

  const blob = join(opsCatalogBlobCacheDir(f.state, 42), BLOB);
  writeFileSync(blob, "corrupt fixture");
  const damaged = await f.run(...f.taskArgs);
  assert.equal(damaged.status, 1);
  assert.equal(damaged.stdout, "outcome: unreadable\nreason: ops-unreadable\n");
  assert.equal(readFileSync(blob, "utf8"), "corrupt fixture");
});

test("W1-T18480 criterion 5: a relative or missing state directory or an unsafe task id is a usage error", async t => {
  const f = fixture(t);
  const stderr = t.mock.method(console, "error", () => {});
  for (const args of [
    ["--state-dir", "relative", ...f.taskArgs.slice(2)],
    f.taskArgs.slice(2),
    ["--state-dir", join(f.dir, "missing"), ...f.taskArgs.slice(2)],
    [...f.taskArgs.slice(0, 2), "task-record", ID],
    [...f.taskArgs.slice(0, 2), "--repo-root", join(f.dir, "missing"), "task-record", ID],
    [...f.taskArgs.slice(0, -1), "../bad"],
    [...f.taskArgs, "--write"],
  ]) {
    assert.equal(await dispatchReadOnlyInspection(args, taskPlan), 2);
    assert.match(String(stderr.mock.calls.at(-1)?.arguments[0]), /^usage: .*task-record <task-id>$/);
  }
});

test("W1-T18480 criterion 6: invariant:inspect-verbs-unchanged — ledger-grep and skill effectiveness keep their arguments, output and exit codes unchanged", async t => {
  const f = fixture(t);
  writeLedger([{ run_id: "task-record", step: "verdict", verdict: "failed" }], {
    dir: f.state,
    rotations: [{ at: "2026-01-02T00:00:00Z", rows: [{
      ts: "2026-01-01T00:00:00Z", run_id: "task-record", step: "skills.selection", task_type: "implement",
      approved_eligible_names: ["fixture"], selected_names: ["fixture"], budget_omitted_names: [], withheld_names: [],
    }] }],
  });
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  for (const args of [["ledger-grep", "task-record"], ["skill", "effectiveness", "fixture"],
    ["ledger-grep", "--repo-root", f.repo, "task-record"]]) {
    const argv = ["--state-dir", f.state, ...args];
    const code = readOnlyInspectionCommand(argv);
    const expected = [stdout.mock.calls.map(call => call.arguments), stderr.mock.calls.map(call => call.arguments)];
    stdout.mock.resetCalls();
    stderr.mock.resetCalls();
    assert.equal(await dispatchReadOnlyInspection(argv, taskPlan), code);
    assert.deepEqual([stdout.mock.calls.map(call => call.arguments), stderr.mock.calls.map(call => call.arguments)], expected);
    stdout.mock.resetCalls();
    stderr.mock.resetCalls();
  }
});

test("W1-T18480 criterion 7: invariant:read-only-diagnostics-create-nothing — the task-record verb writes nothing into the state directory and loads no instance config", t => {
  const f = fixture(t, true);
  const path = join(f.state, "plan-destination.json");
  const before = readFileSync(path, "utf8");
  const configDir = join(f.home, ".config", "remudero");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), "deliberately invalid config");
  writeFileSync(join(f.repo, "plan", "tasks.yaml"), task.replace(ID, "W1-T900001").replace("title: ", "title: !fixture "));
  const result = f.cli(...f.taskArgs);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, opsIdentity);
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(f.state), ["plan-destination.json"]);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(readdirSync(f.home), [".config"]);
  assert.deepEqual(readdirSync(configDir), ["config.json"]);
});
