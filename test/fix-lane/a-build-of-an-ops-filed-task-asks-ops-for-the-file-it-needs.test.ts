// W1-T18795: a build whose committed files import a file its task does not declare asks for that scope. The request looked
// for the record in the public plan only, so a build of a task filed in ops was refused and nobody amended the record.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildScopeSourceCommit } from "#src/lib/proof-amendment.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

const TASK_ID = "W1-T991879";
const DECLARED = "src/reader.ts";
const LEFT_OUT = "src/roster.ts";
const RECORD = `- id: ${TASK_ID}
  title: read the shared roster
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: high
  band_meaning: span
  origin: test
  status: queued
  design: "NO-INVARIANTS: a fixture"
  files:
    - ${DECLARED}
  acceptance:
    - claim: the reader reads the roster
      proof: "grep: names = roster() in ${DECLARED}"
`;
const READER = "import { roster } from \"./roster.js\";\nexport const names = roster();\n";
const ROSTER = "export function roster() { return [\"a\"]; }\n";
const OPS_URL = "https://github.com/fixture-private/ops/pull/17";
type Options = NonNullable<Parameters<typeof runTask>[1]>;

function worker(text: string): WorkerResult {
  return { sessionId: "fixture", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** The ops catalog as the run reads it: one plan file at one commit. */
function catalogRoutes(text: string) {
  const sha = (value: string) => createHash("sha1").update(value).digest("hex");
  const base = "repos/fixture-private/ops";
  const commit = sha(text), tree = sha(`${commit}root`), plan = sha(`${commit}plan`), blob = sha(`blob ${Buffer.byteLength(text)}\0${text}`);
  const entry = (path: string, id: string, type: string, mode: string) => ({ path, sha: id, type, mode });
  return [
    { when: `${base}/git/ref/heads/main`, stdout: JSON.stringify({ object: { type: "commit", sha: commit } }) },
    { when: `${base}/git/commits/${commit}`, stdout: JSON.stringify({ sha: commit, tree: { sha: tree } }) },
    { when: `${base}/git/trees/${tree}`, stdout: JSON.stringify({ sha: tree, truncated: false, tree: [entry("plan", plan, "tree", "040000")] }) },
    { when: `${base}/git/trees/${plan}`, stdout: JSON.stringify({ sha: plan, truncated: false, tree: [entry("tasks.yaml", blob, "blob", "100644")] }) },
    { when: `${base}/git/blobs/${blob}`, stdout: JSON.stringify({ sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") }) },
    { when: base, stdout: JSON.stringify({ id: 42, full_name: "fixture-private/ops", default_branch: "main" }) },
  ];
}

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "rmd-w18795-").dir;
  const { clone: repo } = originWithClone(join(root, "repos", "remudero"), { scope: t, seed: { "plan/tasks.yaml": "[]\n", "README.md": "seed\n", [DECLARED]: "export const names = [];\n" } });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@remudero.invalid");
  originWithClone(join(root, "repos", "ops"), { scope: t, seed: { "plan/tasks.yaml": RECORD } });
  put(root, "state/plan-destination.json", JSON.stringify({ repository: "fixture-private/ops", kinds: [] }));
  put(root, "tasks.yaml", "[]\n");
  mkdirSync(join(root, "hooks"));
  const shims: ReturnType<typeof ghShim>[] = [];
  const before = { path: process.env.PATH, hooks: process.env.RMD_HARNESS_HOOKS_DIR };
  /** Answer the ops catalog's reads with this record from now on. */
  const serve = (text: string) => {
    shims.push(ghShim([...catalogRoutes(text), { when: "pulls?", stdout: "[]" }]));
    process.env.PATH = `${shims.at(-1)!.dir}:${before.path}`;
  };
  serve(RECORD);
  process.env.RMD_HARNESS_HOOKS_DIR = join(root, "hooks");
  t.after(() => {
    process.env.PATH = before.path;
    if (before.hooks === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR; else process.env.RMD_HARNESS_HOOKS_DIR = before.hooks;
    for (const shim of shims) rmSync(shim.dir, { recursive: true, force: true });
  });
  const rows = () => readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  let calls = 0;
  const run = (extra: Partial<Options> = {}) => withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true, planPath: join(root, "tasks.yaml"),
    config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "fixture-claim", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    preopenGate: async () => ({ kind: "pass", durationMs: 1 }),
    otherOpenPrReader: async () => [],
    implementPush: async () => {},
    spawn: (async (args: { cwd: string }) => {
      if (++calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      put(args.cwd, DECLARED, READER);
      put(args.cwd, LEFT_OUT, ROSTER);
      return worker("REPORT\nCOMMIT_MESSAGE: feat(lib): read the shared roster\n");
    }) as typeof spawnWorker,
    ...extra,
  }));
  return { rows, run, serve };
}

/** The ops landing, taking the amended record and opening its pull request. */
function landing() {
  const inputs: TaskFileInput[] = [];
  const landTaskFiles: NonNullable<NonNullable<Options["implementOpsScopeAmendment"]>["landTaskFiles"]> = async (_dir, files) => {
    inputs.push(...files);
    return { landed: files.map((file) => file.relPath), prUrl: OPS_URL, waiting: [], refused: [], setAside: [], pushed: true };
  };
  return { inputs, io: { landTaskFiles } };
}

test("W1-T18795: a build of an ops-filed task that needs one more file gets its record amended in ops", async (t) => {
  const f = fixture(t);
  const ops = landing();
  const result = await f.run({ implementOpsScopeAmendment: ops.io });
  assert.equal(result.verdict, "no_pr");
  const amendment = f.rows().find((row) => row.step === "implement.scope_amendment" && row.outcome !== undefined);
  assert.deepEqual([amendment?.outcome, amendment?.reason, amendment?.detail, amendment?.amendmentUrl], ["created", undefined, undefined, OPS_URL]);
  assert.equal(ops.inputs.length, 1);
  const [record] = parseTasksFromYaml(ops.inputs[0]!.content, "tasks.yaml");
  assert.deepEqual(record?.files, [DECLARED, LEFT_OUT], "exactly the file the build could not load without");
  assert.equal(record?.acceptance?.at(-1)?.proof, `grep: roster( in ${DECLARED}`, "a new module names its caller, as the ops gate asks");
  assert.equal(f.rows().find((row) => row.step === "verdict" && row.reason === "scope_needed")?.amendment_url, OPS_URL);

  const waited = await f.run({ implementScopeAmendmentState: async () => "open", spawn: (async () => assert.fail("a waiting build starts no worker")) as typeof spawnWorker });
  assert.equal(waited.verdict, "blocked_inflight", "the next run waits for the amendment instead of building again");
});

test("W1-T18795: the saved build goes on once the ops record names the file", async (t) => {
  const f = fixture(t);
  const ops = landing();
  await f.run({ implementOpsScopeAmendment: ops.io });
  f.serve(ops.inputs[0]!.content);
  const found: string[] = [];
  const next = await f.run({
    prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
    prCreateExec: (_command, args) => { found.push(args.join(" ")); return ""; },
    spawn: (async (args: { cwd: string }) => {
      assert.equal(readFileSync(join(args.cwd, LEFT_OUT), "utf8"), ROSTER, "nobody writes it a second time");
      return worker("REPORT\nCOMMIT_MESSAGE: feat(lib): read the shared roster\n");
    }) as typeof spawnWorker,
  });
  const commit = f.rows().findLast((row) => row.step === "implement.harness_commit");
  assert.ok(commit?.sha);
  assert.equal(commit.undeclared, undefined, "the commit now holds the file");
  assert.equal(found.length, 1, `the pull request is opened, not ${next.verdict}`);
});

test("W1-T18795: a refused amendment keeps its reason on the ledger", async (t) => {
  const f = fixture(t);
  const refused = await f.run({ implementOpsScopeAmendment: { landTaskFiles: async () =>
    ({ landed: [], waiting: ["plan/tasks.yaml"], refused: [], setAside: [], pushed: false }) } });
  assert.equal(refused.verdict, "no_pr");
  const amendment = f.rows().find((row) => row.step === "implement.scope_amendment" && row.outcome !== undefined);
  assert.deepEqual([amendment?.outcome, amendment?.reason], ["refused", "ops-landing-waiting"]);
});

test("W1-T18795: the commit the amendment reads holds the left-out file and moves nothing", async (t) => {
  const repo = gitRepo({ kind: "build-scope-source", scope: t });
  put(repo.dir, DECLARED, READER);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "the build");
  put(repo.dir, LEFT_OUT, ROSTER);
  const state = () => [repo.git("rev-parse", "HEAD"), repo.git("status", "--porcelain", "--untracked-files=all")];
  const before = state();
  const sha = await buildScopeSourceCommit(repo.dir, before[0]!.trim(), [LEFT_OUT]);
  assert.deepEqual(state(), before);
  assert.equal(repo.git("rev-parse", `${sha}^`).trim(), before[0]!.trim());
  assert.equal(repo.git("show", `${sha}:${LEFT_OUT}`).trim(), ROSTER.trim());
});
