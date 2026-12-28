import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { runTask } from "#src/run-task.js";
import * as amendments from "#src/lib/proof-amendment.js";
import type { ProofAmendmentWritePorts, ScopeAmendmentRequest } from "#src/lib/proof-amendment.js";
const { requestScopeAmendment, readBuildScopeRecovery } = amendments;
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const TASK_ID = "W1-T990226";
const DECLARED = ["src/lib/ci-parity.ts", "src/lib/task-linter.ts", "scripts/diff-class.mjs"];
const LEFT_OUT = "src/lib/rule-suites.ts";
const SHARD = `plan/tasks.d/${TASK_ID}-fixture.yaml`;

const PLAN = [
  `- id: ${TASK_ID}`,
  "  title: a build that imports a left-out file asks for scope",
  "  repo: remudero",
  "  type: implement",
  "  verify: auto",
  "  risk: high",
  "  band_meaning: span",
  `  files: [${DECLARED.join(", ")}]`,
  "  origin: test",
  "  status: queued",
  "  acceptance:",
  "    - claim: ci-parity reads the shared roster",
  "      proof: \"grep: RULE_SUITES in src/lib/ci-parity.ts\"",
  "",
].join("\n");

function worker(text: string): WorkerResult {
  return { sessionId: "fixture", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}left-out-import-`));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, PLAN);
  const hooks = join(root, "empty-fixture-hooks");
  mkdirSync(hooks);
  const origin = gitRepo({ bare: true, kind: "left-out-import-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "left-out-import-seed" });
  seed.git("config", "core.hooksPath", hooks);
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  mkdirSync(dirname(join(seed.dir, SHARD)), { recursive: true });
  writeFileSync(join(seed.dir, SHARD), PLAN);
  writeFileSync(join(seed.dir, "plan/tasks.yaml"), "[]\n");
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repoDir = join(root, "repos", "remudero");
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "core.hooksPath", hooks]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);
  const rows = () => readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const cleanup = () => { origin.cleanup(); seed.cleanup(); rmSync(root, { recursive: true, force: true }); };
  return { root, planPath, rows, cleanup, seed, repoDir };
}

/** The worker writes the declared files and one undeclared file, leaving the commit to the harness. */
function writingSpawn(files: Record<string, string>) {
  let calls = 0;
  return async (args: { cwd: string }) => {
    calls += 1;
    if (calls % 2 === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(args.cwd, path)), { recursive: true });
      writeFileSync(join(args.cwd, path), text);
    }
    return worker("REPORT\nshared the roster\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n");
  };
}

const IMPORTING = {
  "src/lib/ci-parity.ts": "import { RULE_SUITES } from \"./rule-suites.js\";\nexport const parity = RULE_SUITES;\n",
  "src/lib/task-linter.ts": "export { RULE_SUITES as LINTED } from \"./rule-suites.js\";\n",
  "scripts/diff-class.mjs": "import { RULE_SUITES } from \"../src/lib/rule-suites.ts\";\nconsole.log(RULE_SUITES);\n",
  [LEFT_OUT]: "export const RULE_SUITES = [\"a\"];\n",
};

async function dispatch(f: ReturnType<typeof fixture>, spawn: typeof spawnWorker,
  extra: Partial<Parameters<typeof runTask>[1]> = {}) {
  const created: string[][] = [];
  const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true,
    owner: "acme",
    planPath: f.planPath,
    config: { claudeBin: "/bin/true", root: f.root, installRoot: process.cwd(), workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn,
    implementPush: async () => {},
    containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    otherOpenPrReader: async () => [],
    prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
    prCreateExec: (_command, args) => { created.push(args); return ""; },
    ...extra,
  }));
  return { result, created };
}


function amendmentIo(f: ReturnType<typeof fixture>) {
  const prs: Array<Parameters<ProofAmendmentWritePorts["createPr"]>[0]> = [];
  const io: NonNullable<Parameters<typeof runTask>[1]>["implementScopeAmendmentPortsIo"] = {
    gitPushFn: (_wp, branch, sha) => {
      execFileSync("git", ["-C", f.repoDir, "update-ref", `refs/remotes/origin/${branch}`, sha]);
    }, probeExistingPlanPrFn: () => undefined,
    createPlanPrRestFn: (_fetch, _owner, _repo, opts) => {
      prs.push(opts);
      return { prUrl: "https://github.com/acme/remudero/pull/7", prNumber: 7 };
    },
    assertLiveWriteAllowedFn: () => {},
  };
  return { prs, io };
}

function saved(f: ReturnType<typeof fixture>) {
  const row = f.rows().findLast((r) => r.step === "implement.scope_needed");
  assert.equal(typeof row?.recovery_path, "string");
  const path = row!.recovery_path as string;
  const result = readBuildScopeRecovery(path, TASK_ID);
  if (result.status !== "verified") assert.fail(result.reason);
  return { path, data: result.data };
}

function mergeAmendment(f: ReturnType<typeof fixture>, branch: string) {
  const text = execFileSync("git", ["-C", f.repoDir, "show", `refs/remotes/origin/${branch}:${SHARD}`], { encoding: "utf8" });
  writeFileSync(join(f.seed.dir, SHARD), text);
  f.seed.git("add", SHARD);
  f.seed.git("commit", "-qm", "merge scope amendment");
  f.seed.git("push", "-q", "origin", "main");
  writeFileSync(f.planPath, text);
}

test("W1-T10070: a build with no PR opens a shard amendment for its companions", async () => {
  const f = fixture();
  try {
    const amendment = amendmentIo(f);
    const { result, created } = await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker,
      { implementScopeAmendmentPortsIo: amendment.io });
    assert.equal(result.verdict, "no_pr");
    assert.equal(created.length, 0);
    assert.equal(amendment.prs.length, 1);
    const stop = f.rows().find((r) => r.step === "verdict" && r.reason === "scope_needed");
    assert.match(String(stop?.pre_dispatch_contract_revision), /^pre-dispatch-v1:[a-f0-9]{64}$/, "the stop saves which record it saw (W1-T18537)");
    const pr = amendment.prs[0]!;
    assert.match(pr.head, new RegExp(`^scope-amendment/${TASK_ID}-build-[a-f0-9]{20}$`));
    assert.match(pr.title, /files for its build$/);
    const changedShard = execFileSync("git", ["-C", f.repoDir, "show", `refs/remotes/origin/${pr.head}:${SHARD}`], { encoding: "utf8" });
    assert.deepEqual(parse(changedShard)[0].files.sort(), [...DECLARED, LEFT_OUT].sort());
    const recovery = saved(f);
    assert.equal(Buffer.from(recovery.data.companions[0]!.bytes, "base64").toString(), IMPORTING[LEFT_OUT]);
    const removed = f.rows().find((r) => r.step === "worktree.remove" && r.on === "implement.scope_needed");
    assert.ok(removed, "recovery exists after reclaim");
    assert.ok(f.rows().findIndex((r) => r.recovery_path === recovery.path) < f.rows().findIndex((r) => r.step === "worktree.remove" && r.on === "implement.scope_needed"));
    const waited = await dispatch(f, (async () => assert.fail("pending amendment must not spawn")) as typeof spawnWorker,
      { implementScopeAmendmentState: async () => "open" });
    assert.equal(waited.result.verdict, "blocked_inflight");
    assert.equal(f.rows().findLast((r) => r.step === "verdict")?.scopeAmendmentsPending, 1);
  } finally { f.cleanup(); }
});

test("W1-T10070: the saved companion seeds the re-dispatched build", async () => {
  const f = fixture();
  try {
    const amendment = amendmentIo(f);
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, { implementScopeAmendmentPortsIo: amendment.io });
    const recovery = saved(f);
    mergeAmendment(f, amendment.prs[0]!.head);
    let spawns = 0;
    const { created } = await dispatch(f, (async (args) => {
      spawns++;
      for (const [path, text] of Object.entries(IMPORTING)) assert.equal(readFileSync(join(args.cwd, path), "utf8"), text);
      if (spawns === 1) return worker("RECON REPORT\nOBSERVED: saved work is present\n");
      assert.match(args.prompt, /Recovered build work/);
      return worker("REPORT\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n");
    }) as typeof spawnWorker);
    assert.equal(spawns, 2);
    assert.equal(created.length, 1);
    assert.equal(f.rows().filter((r) => r.step === "implement.scope_restored").length, 1);
    const commit = f.rows().findLast((r) => r.step === "implement.harness_commit");
    assert.ok(commit?.sha);
    assert.equal(commit.undeclared, undefined);
    assert.equal(execFileSync("git", ["-C", f.repoDir, "show", `${commit!.sha}:${LEFT_OUT}`], { encoding: "utf8" }), IMPORTING[LEFT_OUT]);
    assert.ok(existsSync(recovery.path), "the durable save survives successful consumption");
  } finally { f.cleanup(); }
});

test("W1-T10070: an unverifiable save runs a fresh build and names it", async () => {
  const f = fixture();
  try {
    const amendment = amendmentIo(f);
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, { implementScopeAmendmentPortsIo: amendment.io });
    const recovery = saved(f);
    const tampered = JSON.parse(readFileSync(recovery.path, "utf8"));
    tampered.data.companions[0].bytes = Buffer.from("corrupted").toString("base64");
    writeFileSync(recovery.path, JSON.stringify(tampered));
    mergeAmendment(f, amendment.prs[0]!.head);
    let spawns = 0;
    const { created } = await dispatch(f, (async (args) => {
      spawns++;
      assert.equal(existsSync(join(args.cwd, LEFT_OUT)), false);
      if (spawns === 1) return worker("RECON REPORT\nOBSERVED: fresh build\n");
      assert.doesNotMatch(args.prompt, /Recovered build work/);
      for (const [path, text] of Object.entries(IMPORTING)) {
        mkdirSync(dirname(join(args.cwd, path)), { recursive: true });
        writeFileSync(join(args.cwd, path), text);
      }
      return worker("REPORT\nCOMMIT_MESSAGE: feat(ci): rebuild the rule-suite roster\n");
    }) as typeof spawnWorker);
    assert.equal(created.length, 1);
    assert.equal(f.rows().findLast((r) => r.step === "run.start")?.scope_recovery, "unverifiable");
    assert.match(String(f.rows().findLast((r) => r.step === "run.start")?.recovery_reason), /checksum/);
    assert.equal(f.rows().findLast((r) => r.step === "implement.scope_recovery_fresh")?.recovery_path, recovery.path);
  } finally { f.cleanup(); }
});

function writePorts(text = PLAN) {
  const writes: string[] = [];
  const prs: Array<Parameters<ProofAmendmentWritePorts["createPr"]>[0]> = [];
  const records = new Map();
  const ports: ProofAmendmentWritePorts = {
    repoDir: "/fixture", findShard: () => ({ path: SHARD, text }),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: (_path, text) => { writes.push(text); },
    gitAdd: () => {}, gitCommit: () => "amendment", gitPush: () => {}, probeExisting: () => undefined,
    createPr: (pr) => { prs.push(pr); return { prUrl: "https://github.com/acme/remudero/pull/7", prNumber: 7 }; },
    worktreePathFor: () => "/fixture/amendment", lookupIdentity: (key) => records.get(key),
    recordIdentity: (key, value) => { records.set(key, value); },
    updateBranch: () => assert.fail("a build has no implementation branch to update"),
  };
  return { ports, writes, prs, records };
}

const buildRequest: ScopeAmendmentRequest = {
  kind: "build", taskId: TASK_ID, headRef: `run-${TASK_ID}-1`, prNumber: 0, prUrl: "", headSha: "head",
  paths: [LEFT_OUT], importers: ["src/consumer.ts"], changedPaths: [LEFT_OUT, "src/consumer.ts"],
};

test("a pre-PR amendment admits an observed undeclared importer and resumes by build identity", () => {
  const p = writePorts();
  const first = requestScopeAmendment(buildRequest, p.ports);
  assert.equal(first.kind, "created");
  assert.deepEqual(parse(p.writes[0]!)[0].files.sort(), [...DECLARED, LEFT_OUT, "src/consumer.ts"].sort());
  assert.match([...p.records.keys()][0], new RegExp(`^scope:${TASK_ID}:build:run-${TASK_ID}-1:`));
  assert.equal(requestScopeAmendment(buildRequest, p.ports).kind, "resumed");
  for (const [key, value] of p.records) p.records.set(key, { ...value, merged: true });
  assert.equal(requestScopeAmendment(buildRequest, p.ports).kind, "resumed");
  assert.equal(p.prs.length, 1);
});

test("pre-PR scope retains the path fence and requires the matching run branch", () => {
  for (const change of [
    { headRef: "feature/no-task" }, { headRef: "run-W1-T42-1" }, { prNumber: 7 },
    { paths: ["../escape"], changedPaths: ["../escape", "src/consumer.ts"] },
    { paths: ["plan/tasks.yaml"], changedPaths: ["plan/tasks.yaml", "src/consumer.ts"] },
    { importers: ["test/consumer.test.ts"], changedPaths: [LEFT_OUT, "test/consumer.test.ts"] },
    { importers: ["src/unobserved.ts"] },
  ]) {
    const p = writePorts();
    assert.equal(requestScopeAmendment({ ...buildRequest, ...change }, p.ports).kind, "refused");
    assert.deepEqual(p.writes, []);
    assert.deepEqual(p.prs, []);
  }
  const p = writePorts();
  assert.equal(requestScopeAmendment({ ...buildRequest, kind: undefined }, p.ports).kind, "refused");
});

test("a missing saved build is named before a fresh worker starts", async () => {
  const f = fixture();
  try {
    const amendment = amendmentIo(f);
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, { implementScopeAmendmentPortsIo: amendment.io });
    const recovery = saved(f);
    rmSync(recovery.path);
    mergeAmendment(f, amendment.prs[0]!.head);
    let spawns = 0;
    await dispatch(f, (async (args) => {
      spawns++;
      assert.equal(existsSync(join(args.cwd, LEFT_OUT)), false);
      assert.equal(f.rows().findLast((r) => r.step === "run.start")?.scope_recovery, "missing");
      return worker(spawns === 1 ? "RECON REPORT\nOBSERVED: fresh\n" : "REPORT\nfresh build has no edits\n");
    }) as typeof spawnWorker);
    assert.equal(spawns, 2);
    assert.match(String(f.rows().findLast((r) => r.step === "implement.scope_recovery_fresh")?.reason), /ENOENT/);
  } finally { f.cleanup(); }
});

test("a saved patch that conflicts with main leaves main's file clean and names the conflict", async () => {
  const f = fixture();
  try {
    const amendment = amendmentIo(f);
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, { implementScopeAmendmentPortsIo: amendment.io });
    mergeAmendment(f, amendment.prs[0]!.head);
    const path = DECLARED[0]!;
    mkdirSync(dirname(join(f.seed.dir, path)), { recursive: true });
    writeFileSync(join(f.seed.dir, path), "export const fromMain = true;\n");
    f.seed.git("add", path);
    f.seed.git("commit", "-qm", "independent main edit");
    f.seed.git("push", "-q", "origin", "main");
    let spawns = 0;
    await dispatch(f, (async (args) => {
      spawns++;
      assert.equal(readFileSync(join(args.cwd, path), "utf8"), "export const fromMain = true;\n");
      for (const kept of Object.keys(IMPORTING).filter((file) => file !== path)) {
        assert.equal(readFileSync(join(args.cwd, kept), "utf8"), IMPORTING[kept as keyof typeof IMPORTING], kept);
      }
      if (spawns === 1) return worker("RECON REPORT\nOBSERVED: saved work is present\n");
      assert.match(args.prompt, /Recovered build work/);
      assert.ok(args.prompt.includes(`Main has changed the same places in: ${path}.`));
      assert.ok(args.prompt.includes("+export const parity = RULE_SUITES;"), "the edit to make again is shown");
      return worker("REPORT\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n");
    }) as typeof spawnWorker);
    assert.equal(spawns, 2);
    const restored = f.rows().findLast((r) => r.step === "implement.scope_restored");
    assert.deepEqual(restored?.clashed_paths, [path]);
    assert.deepEqual(restored?.ungranted_paths, []);
    assert.equal(f.rows().some((r) => r.step === "implement.scope_recovery_fresh"), false);
  } finally { f.cleanup(); }
});

const REFUSED = { implementScopeAmendment: () => ({ kind: "refused" as const, reason: "ops-landing-failed", detail: "not for a prompt" }) };
const DECLARED_ONLY = Object.fromEntries(DECLARED.map((path) => [path, `export const RULE_SUITES = [${JSON.stringify(path)}];\n`]));

test("a build that was refused the file it asked for goes on with its saved work and is told why", async () => {
  const f = fixture();
  try {
    const first = await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, REFUSED);
    assert.equal(first.result.verdict, "no_pr");
    let spawns = 0;
    const { created } = await dispatch(f, (async (args) => {
      spawns++;
      for (const path of DECLARED) assert.equal(readFileSync(join(args.cwd, path), "utf8"), IMPORTING[path as keyof typeof IMPORTING]);
      assert.equal(existsSync(join(args.cwd, LEFT_OUT)), false, "the harness never writes a file the task may not change");
      if (spawns === 1) return worker("RECON REPORT\nOBSERVED: saved work is present\n");
      assert.ok(args.prompt.includes(`also changed ${LEFT_OUT}, which this task may not change`));
      assert.ok(args.prompt.includes("not granted (ops-landing-failed)"));
      assert.equal(args.prompt.includes("not for a prompt"), false);
      for (const [path, text] of Object.entries(DECLARED_ONLY)) writeFileSync(join(args.cwd, path), text);
      return worker("REPORT\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n");
    }) as typeof spawnWorker, REFUSED);
    assert.equal(spawns, 2);
    assert.equal(created.length, 1, "the second build opens its pull request");
    assert.deepEqual(f.rows().findLast((r) => r.step === "implement.scope_restored")?.ungranted_paths, [LEFT_OUT]);
  } finally { f.cleanup(); }
});

/** Opens a pull request for a build that has a save; `atOpen` runs while GitHub creates it. Returns the save's pointer and the rows. */
async function openWithSave(atOpen: (pointer: string) => void, check: (pointer: string, opened: Record<string, unknown>) => void) {
  const f = fixture();
  const pull = join(f.root, "pull.json");
  try {
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, REFUSED);
    const pointer = join(dirname(saved(f).path), "latest.json");
    assert.ok(existsSync(pointer), "control: the build saved its work");
    const sha = "c".repeat(40);
    const open = () => dispatch(f, writingSpawn(DECLARED_ONLY) as typeof spawnWorker, { ...REFUSED, handOffAtPrOpen: true, readHeadShaForProvenance: () => sha, prCreateExec: (_command, args) => {
      atOpen(pointer);
      const branch = args.map((arg) => /run-W1-T\d+-\d+/.exec(arg)?.[0]).find(Boolean);
      writeFileSync(pull, JSON.stringify({ headRefName: branch, body: `Remudero-Task: ${TASK_ID}` }));
      return JSON.stringify({ html_url: "https://github.com/acme/remudero/pull/8", number: 8 });
    } });
    await withGhShim([{ when: "pr view", stdoutFile: pull },
      { when: "/pulls/8", stdout: JSON.stringify({ number: 8, state: "open", merged: false, head: { sha } }) },
      { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "queued" }] }) },
      { when: "/status", stdout: JSON.stringify({ statuses: [] }) }], open, { kind: "scope-pr" });
    const opened = f.rows().find((r) => r.step === "pr.opened");
    assert.ok(opened, "control: the pull request opened");
    check(pointer, opened);
  } finally { f.cleanup(); }
}

test("a saved build is not used again once its pull request is open", async () => {
  let keptUntilOpen: boolean | undefined;
  await openWithSave((pointer) => { keptUntilOpen = existsSync(pointer); }, (pointer, opened) => {
    assert.equal(keptUntilOpen, true, "the save is kept until then");
    assert.equal(existsSync(pointer), false);
    assert.equal(opened.scope_save_kept, undefined);
  });
});

test("a save that cannot be removed is named on the row of the opened pull request", async () => {
  await openWithSave((pointer) => { rmSync(pointer); mkdirSync(pointer); }, (_pointer, opened) => {
    assert.match(String(opened.scope_save_kept), /EISDIR|is a directory/i);
  });
});

test("a request closed without being granted keeps the saved work, and an open one still waits", async () => {
  const f = fixture();
  try {
    const amendment = amendmentIo(f);
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, { implementScopeAmendmentPortsIo: amendment.io });
    let spawns = 0;
    const next = (state: "open" | "closed") => dispatch(f, (async (args) => {
      spawns++;
      assert.equal(readFileSync(join(args.cwd, DECLARED[0]!), "utf8"), IMPORTING[DECLARED[0]! as keyof typeof IMPORTING]);
      if (spawns === 2) assert.match(args.prompt, /the request was closed without being granted/);
      for (const [path, text] of Object.entries(DECLARED_ONLY)) if (spawns === 2) writeFileSync(join(args.cwd, path), text);
      return worker(spawns === 1 ? "RECON REPORT\nOBSERVED: saved work\n" : "REPORT\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n");
    }) as typeof spawnWorker, { implementScopeAmendmentState: async () => state, ...REFUSED });
    assert.equal((await next("open")).result.verdict, "blocked_inflight");
    assert.equal(spawns, 0);
    assert.equal((await next("closed")).created.length, 1);
    assert.equal(spawns, 2);
  } finally { f.cleanup(); }
});

/** A later run of the task that wrote DECLARED_ONLY and was handed off at a daemon restart. */
function handOff(f: ReturnType<typeof fixture>) {
  const branch = `run-${TASK_ID}-1791807256528`;
  f.seed.git("checkout", "-q", "-b", branch);
  for (const [path, text] of Object.entries(DECLARED_ONLY)) {
    mkdirSync(dirname(join(f.seed.dir, path)), { recursive: true });
    writeFileSync(join(f.seed.dir, path), text);
    f.seed.git("add", path);
  }
  f.seed.git("commit", "-qm", "wip: the later run");
  const head = f.seed.git("rev-parse", "HEAD").trim();
  f.seed.git("push", "-q", "origin", branch);
  f.seed.git("checkout", "-q", "main");
  appendFileSync(join(f.root, "state", "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), task_id: TASK_ID, run_id: "later",
    step: "run.freshness_handoff", waiting_on: "worker", branch, head_sha: head })}\n`);
}

test("a restored checkpoint is not overwritten by an older saved build", async () => {
  const f = fixture();
  try {
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, REFUSED);
    handOff(f);
    let spawns = 0;
    await dispatch(f, (async (args) => {
      spawns++;
      for (const [path, text] of Object.entries(DECLARED_ONLY)) assert.equal(readFileSync(join(args.cwd, path), "utf8"), text, path);
      assert.doesNotMatch(args.prompt, /Recovered build work|The run before this one was told/);
      return worker(spawns === 1 ? "RECON REPORT\nOBSERVED: later work\n" : "REPORT\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n");
    }) as typeof spawnWorker, REFUSED);
    assert.equal(spawns, 2);
    assert.equal(f.rows().findLast((r) => r.step === "implement.checkpoint_restored")?.scope_recovery_superseded, true);
  } finally { f.cleanup(); }
});

test("a run that goes on from a checkpoint is still told what the saved build lost", async () => {
  const f = fixture();
  try {
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, REFUSED);
    await dispatch(f, (async () => worker("RECON REPORT\nOBSERVED: nothing done yet\n")) as typeof spawnWorker, REFUSED);
    handOff(f);
    const prompts: string[] = [];
    await dispatch(f, (async (args) => {
      prompts.push(args.prompt);
      return worker(prompts.length === 1 ? "RECON REPORT\nOBSERVED: later work\n" : "REPORT\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n");
    }) as typeof spawnWorker, REFUSED);
    assert.ok(prompts[1]?.includes(`also changed ${LEFT_OUT}, which this task may not change`));
    assert.match(prompts[1]!, /The run before this one was told the following/);
  } finally { f.cleanup(); }
});

test("a granted build does not wait for a test that its own proof admitted", async () => {
  const f = fixture();
  try {
    const amendment = amendmentIo(f);
    await dispatch(f, writingSpawn(IMPORTING) as typeof spawnWorker, { implementScopeAmendmentPortsIo: amendment.io });
    const recovery = saved(f);
    const pointerPath = join(dirname(recovery.path), "latest.json");
    const pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
    // The save lists every committed file. The record never names a test that the harness admitted by its proof's title.
    writeFileSync(pointerPath, JSON.stringify({ ...pointer, paths: [...pointer.paths, "test/admitted-by-title.test.ts"] }));
    mergeAmendment(f, amendment.prs[0]!.head);
    let spawns = 0;
    await dispatch(f, (async () => worker(++spawns === 1 ? "RECON REPORT\nOBSERVED: saved work\n" : "REPORT\nCOMMIT_MESSAGE: feat(ci): share the rule-suite roster\n")) as typeof spawnWorker,
      { implementScopeAmendmentState: async () => "merged" });
    assert.equal(spawns, 2);
  } finally { f.cleanup(); }
});

test("scope recovery never reads a companion through a replaced ancestor or leaf", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scope-recovery-race-`));
  const lib = join(root, "src", "lib");
  const outside = join(root, "outside");
  const save = (swap: () => void) => amendments.saveBuildScopeRecovery({
    root, taskId: TASK_ID, branch: `run-${TASK_ID}-1`, amendmentUrl: "https://github.com/acme/remudero/pull/7",
    worktreePath: root, headSha: "a".repeat(40), companions: ["src/lib/companion.ts"],
    git: (args) => {
      if (args[0] !== "diff") return "a".repeat(40);
      if (args.includes("--name-only")) return "src/consumer.ts\0";
      const output = args.find(arg => arg.startsWith("--output="));
      if (output) writeFileSync(output.slice("--output=".length), "saved patch");
      return output ? "" : "saved patch";
    },
    // The real descriptor-relative reader, run right after the path is swapped: no check-then-open window is left to win.
    io: { run: (script, input) => { swap(); return execFileSync("python3", ["-I", "-c", script], { input, encoding: "utf8" }); } },
  });
  try {
    mkdirSync(lib, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(lib, "companion.ts"), "checked companion\n", { mode: 0o755 });
    writeFileSync(join(outside, "companion.ts"), "outside the worktree\n");
    const path = await save(() => {});
    const saved = readBuildScopeRecovery(path, TASK_ID);
    if (saved.status !== "verified") assert.fail(saved.reason);
    assert.equal(Buffer.from(saved.data.companions[0]!.bytes, "base64").toString(), "checked companion\n", "control: an unswapped companion is read");
    assert.equal(saved.data.companions[0]!.mode, 0o755);
    rmSync(join(root, "state"), { recursive: true, force: true });
    await assert.rejects(save(() => {
      renameSync(lib, join(root, "src", "lib-original"));
      symlinkSync(outside, lib);
    }), /scope recovery requires a regular path/, "a replaced ancestor directory is refused, not followed");
    rmSync(lib);
    renameSync(join(root, "src", "lib-original"), lib);
    await assert.rejects(save(() => {
      renameSync(join(lib, "companion.ts"), join(lib, "original.ts"));
      symlinkSync(join(outside, "companion.ts"), join(lib, "companion.ts"));
    }), /scope recovery requires a regular path/, "a replaced leaf is refused, not followed");
    assert.equal(existsSync(join(root, "state")), false, "a refused read saves nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restore refuses an existing companion and names a cleanup that did not finish", async () => {
  const saved = { version: 1 as const, taskId: TASK_ID, branch: `run-${TASK_ID}-1`, amendmentUrl: "", headSha: "a".repeat(40),
    patch: "saved patch", committedPaths: ["src/consumer.ts"], companions: [{ path: "src/lib/rule-suites.ts", bytes: "eA==", mode: 0o644 }] };
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scope-recovery-restore-`));
  const reply = (entries: unknown) => JSON.stringify({ ok: true, entries });
  try {
    await assert.rejects(amendments.restoreBuildScopeRecovery(saved, root, () => "", {
      run: () => reply([{ path: "src/lib/rule-suites.ts", data: "eQ==", mode: 0o644 }]),
    }), /recovery companion already exists: src\/lib\/rule-suites\.ts/);
    const restores: boolean[] = [];
    const git: string[][] = [];
    const failed = await amendments.restoreBuildScopeRecovery(saved, root, (args) => { git.push(args); return ""; }, {
      run: (_script, input) => {
        const { restore } = JSON.parse(input) as { restore: boolean };
        if (!restore) return reply([{ path: "src/lib/rule-suites.ts", data: null, mode: 0 }]);
        restores.push(restore);
        return JSON.stringify({ ok: false, error: restores.length === 1 ? "restore refused" : "cleanup refused" });
      },
    }).then(() => undefined, (error: unknown) => error);
    assert.ok(failed instanceof AggregateError, String(failed));
    assert.match(failed.message, /cleanup did not finish: .*cleanup refused/);
    assert.match(String(failed.errors[0]), /restore refused/);
    assert.deepEqual(git.at(-1), ["reset", "--hard", "HEAD"]);
    assert.equal(existsSync(join(root, ".rmd-build-scope.patch")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scope recovery refuses symlinks and non-regular companions before saving", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scope-recovery-file-`));
  try {
    writeFileSync(join(root, "target.ts"), "unrelated content\n");
    symlinkSync(join(root, "target.ts"), join(root, "link.ts"));
    mkdirSync(join(root, "directory.ts"));
    mkdirSync(join(root, "real-dir"));
    writeFileSync(join(root, "real-dir", "inner.ts"), "unrelated content\n");
    symlinkSync(join(root, "real-dir"), join(root, "linked-dir"));
    for (const [path, expected] of [["link.ts", /requires a regular path/], ["directory.ts", /Is a directory/],
      ["missing.ts", /companion is missing: missing\.ts/], ["linked-dir/inner.ts", /requires a regular path/],
      ["target.ts/inner.ts", /requires a regular path/]] as const) {
      await assert.rejects(amendments.saveBuildScopeRecovery({
        root, taskId: TASK_ID, branch: `run-${TASK_ID}-1`, amendmentUrl: "",
        worktreePath: root, headSha: "a".repeat(40), companions: [path],
        git: () => assert.fail("an unsafe companion must fail before any git operation"),
      }), expected);
    }
    assert.equal(existsSync(join(root, "state")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a build's scope wait reads its amendment PR's state from GitHub's own fields", async () => {
  const { readBuildScopeAmendmentState } = await import("#src/run-task.js");
  const url = "https://github.com/acme/remudero/pull/7";
  const asked: string[][] = [];
  const reply = (body: unknown) => async (args: string[]) => { asked.push(args); return body; };
  assert.equal(await readBuildScopeAmendmentState(url, reply({ state: "MERGED" })), "merged");
  assert.equal(await readBuildScopeAmendmentState(url, reply({ state: "CLOSED", mergedAt: "2026-10-21T00:00:00Z" })), "merged");
  assert.equal(await readBuildScopeAmendmentState(url, reply({ state: "OPEN" })), "open");
  assert.equal(await readBuildScopeAmendmentState(url, reply({ state: "CLOSED" })), "closed");
  await assert.rejects(readBuildScopeAmendmentState(url, reply({ state: "DRAFT" })), /scope amendment state is unreadable/);
  assert.deepEqual(asked[0], ["pr", "view", url, "--json", "state,mergedAt"]);
});
