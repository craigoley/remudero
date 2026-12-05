import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { renderAcceptanceBlock } from "#src/lib/plan-pr-emitter.js";
import { markUnbackedBodyGuards, parseAcceptanceBlock } from "#src/lib/review.js";
import { loadPlanFromYaml, type AcceptanceCriterion } from "#src/lib/plan.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { runTask } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const gateSpecifier = "#scripts/proof-discrimination-gate.mjs";
const { honouredGuards, BODY_CRITERIA_SOURCE } = await import(gateSpecifier);
type Criterion = AcceptanceCriterion & { kind?: "guard" };
const criteria: Criterion[] = [
  { claim: "ordinary behavior", proof: "unit test: ordinary behavior" },
  { claim: "single line guard", proof: "unit test: single line guard", kind: "guard" },
  { claim: "guard with a | pipe", proof: "grep: alpha\\|beta in src/fixture.ts", kind: "guard" },
  { claim: "another ordinary behavior", proof: "unit test: another ordinary behavior" },
];

test("a guard criterion renders its kind and parses back as a guard", () => {
  const block = renderAcceptanceBlock(criteria);
  assert.equal(block, [
    "Acceptance:",
    "- ordinary behavior | unit test: ordinary behavior",
    "- single line guard | unit test: single line guard",
    "  kind: guard",
    '- claim: "guard with a | pipe"',
    '  proof: "grep: alpha\\\\|beta in src/fixture.ts"',
    "  kind: guard",
    "- another ordinary behavior | unit test: another ordinary behavior",
  ].join("\n"));
  assert.deepEqual(parseAcceptanceBlock(block), criteria);
});

test("a block that loses a guard kind is refused", () => {
  // Fault the serialization step while keeping the real parser and round-trip check.
  const originalJoin = Array.prototype.join;
  let dropped = 0;
  Array.prototype.join = function (this: string[], separator?: string) {
    if (this[0] !== "Acceptance:") return originalJoin.call(this, separator);
    dropped++;
    return originalJoin.call(this.filter(line => line !== "  kind: guard"), separator);
  };
  try {
    assert.throws(() => renderAcceptanceBlock(criteria), /lossless round trip refused at criterion 2/);
    assert.equal(dropped, 1, "the renderer's block was serialized without its guard lines");
  } finally {
    Array.prototype.join = originalJoin;
  }
});

test("an ops run body carries its record's guard kinds", async t => {
  const id = "W1-T900008", title = "Publish fixture guard criteria";
  const record = `- id: ${id}\n  title: ${title}\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: medium\n  origin: test#guard-round-trip\n  files: [src/fixture.ts]\n  acceptance: ${JSON.stringify(criteria)}\n`;
  const parsedRecord = loadPlanFromYaml(record, "ops fixture").tasks[0]!;
  assert.deepEqual(parsedRecord.acceptance, criteria, "the catalog loader preserves the authored guard kinds");
  const root = gitRepo({ scope: t }), origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ scope: t });
  mkdirSync(join(seed.dir, "plan"));
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), "[]\n");
  seed.git("add", "plan"); seed.git("commit", "--quiet", "-m", "test: seed public plan");
  seed.addRemote("origin", origin.dir); seed.git("push", "--quiet", "origin", "main");
  const repo = gitRepo({ cloneFrom: origin.dir, scope: t });
  repo.git("config", "user.name", "fixture"); repo.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root.dir, "repos")); renameSync(repo.dir, join(root.dir, "repos", "remudero"));
  const planPath = join(root.dir, "tasks.yaml"); writeFileSync(planPath, "[]\n");
  mkdirSync(join(root.dir, "state"));
  writeFileSync(join(root.dir, "state", "plan-destination.json"), JSON.stringify({ repository: "fixture-private/ops", kinds: [] }));
  const hash = (value: string) => createHash("sha1").update(value).digest("hex");
  const commit = hash(record), tree = hash(commit + "root"), plan = hash(commit + "plan");
  const blob = hash(`blob ${Buffer.byteLength(record)}\0${record}`), base = "repos/fixture-private/ops";
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  const branch = `run-${id}-${now}`, url = "https://github.com/craigoley/remudero/pull/7";
  const oldBody = `Acceptance:\n- old | unit test: old\n\nRemudero-Task: ${id}`;
  const gh = ghShim([
    { when: `${base}/git/ref/heads/main`, stdout: JSON.stringify({ object: { type: "commit", sha: commit } }) },
    { when: `${base}/git/commits/${commit}`, stdout: JSON.stringify({ sha: commit, tree: { sha: tree } }) },
    { when: `${base}/git/trees/${tree}`, stdout: JSON.stringify({ sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] }) },
    { when: `${base}/git/trees/${plan}`, stdout: JSON.stringify({ sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }) },
    { when: `${base}/git/blobs/${blob}`, stdout: JSON.stringify({ sha: blob, encoding: "base64", size: Buffer.byteLength(record), content: Buffer.from(record).toString("base64") }) },
    { when: base, stdout: JSON.stringify({ id: 42, full_name: "fixture-private/ops", default_branch: "main" }) },
    { when: "pulls?", stdout: "[]" },
    { when: "PATCH repos/", stdout: "{}" },
    { when: "--json body", stdout: JSON.stringify({ body: oldBody }) },
    { when: "pr view", stdout: JSON.stringify({ headRefName: branch, body: oldBody, number: 7 }) },
    { when: "/pulls/7", stdout: JSON.stringify({ number: 7, state: "open", merged: false, head: { sha: "c".repeat(40) } }) },
    { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "queued" }] }) },
    { when: "/status", stdout: JSON.stringify({ statuses: [] }) },
  ]);
  const priorPath = process.env.PATH, priorHooks = process.env.RMD_HARNESS_HOOKS_DIR;
  process.env.PATH = `${gh.dir}:${priorPath}`;
  mkdirSync(join(root.dir, "hooks")); process.env.RMD_HARNESS_HOOKS_DIR = join(root.dir, "hooks");
  t.after(() => {
    process.env.PATH = priorPath;
    if (priorHooks === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR; else process.env.RMD_HARNESS_HOOKS_DIR = priorHooks;
    rmSync(gh.dir, { recursive: true, force: true });
  });
  let workers = 0;
  const outcome = await withLiveWritesAllowed(() => runTask(id, {
    config: { claudeBin: "/bin/true", root: root.dir, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath, handOffAtPrOpen: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "fixture-claim", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async token => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40), preopenGate: async () => ({ kind: "pass", durationMs: 1 }),
    spawn: async args => {
      if (++workers > 1) {
        mkdirSync(join(args.cwd, "src"), { recursive: true });
        writeFileSync(join(args.cwd, "src", "fixture.ts"), "export const fixture = true;\n");
      }
      return {
        sessionId: "fixture", costUsd: 0, numTurns: 1,
        text: workers === 1 ? "RECON REPORT\nOBSERVED: fixture\n" : `REPORT\nCOMMIT_MESSAGE: feat(test): implement fixture\nPR_URL: ${url}\n`,
        blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
        childEnvKeys: [], model: "fixture", effort: "fixture", modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      } satisfies WorkerResult;
    },
  }));
  assert.equal(outcome.verdict, "handed_off");
  assert.ok(gh.calls().some(call => call.includes(`${base}/git/blobs/${blob}`)), "the real ops reader loaded the record");
  const trace = readFileSync(join(gh.dir, "events.log"), "utf8");
  const writes = [...trace.matchAll(/^start\t(\d+)\t([\s\S]*?)^end\t\1\t/gm)]
    .map(match => match[2]!).filter(call => call.startsWith("api -X PATCH repos/craigoley/remudero/pulls/7"));
  assert.ok(writes.length > 0, "opsRunPublication produced an actual body write through the shim");
  for (const call of writes) {
    const body = call.slice(call.indexOf(" -f body=") + 9), parsed = parseAcceptanceBlock(body);
    assert.deepEqual(parsed, parsedRecord.acceptance);
    assert.equal(body.split("\n").filter(line => line === "  kind: guard").length, 2);
    assert.equal(honouredGuards(parsed, BODY_CRITERIA_SOURCE, id).filter((c: Criterion) => c.kind === "guard").length, 2);
    assert.deepEqual(markUnbackedBodyGuards(parsedRecord.acceptance!, parsed, false).unbacked, []);
  }
});

test("W1-T16098 criterion 4: non-guard blocks retain their exact original bytes", () => {
  const ordinary = [
    { claim: "ordinary", proof: "unit test: ordinary" },
    { claim: 'a "quoted" | claim', proof: 'grep: left\\|right in src/fixture.ts' },
    { claim: "proof pipe", proof: "grep: alpha|beta in src/fixture.ts" },
  ];
  assert.equal(renderAcceptanceBlock(ordinary), [
    "Acceptance:",
    "- ordinary | unit test: ordinary",
    '- claim: "a \\"quoted\\" | claim"',
    '  proof: "grep: left\\\\|right in src/fixture.ts"',
    '- claim: "proof pipe"',
    '  proof: "grep: alpha|beta in src/fixture.ts"',
  ].join("\n"));
  assert.deepEqual(parseAcceptanceBlock(renderAcceptanceBlock(ordinary)), ordinary);
});
