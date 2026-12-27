import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { SAVED_EDITS_COUNTS_COMMAND } from "#src/lib/compaction.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readGateSummary } from "#src/lib/preopen-gate.js";
import type { spawnWorker, WorkerResult } from "#src/lib/worker.js";
import { pathToFileURL } from "node:url";
// @ts-ignore the executable .mjs module has no declaration file.
import { evaluateCensusPrecheck } from "#scripts/census-precheck.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runUntilPush, STOP_AT_PUSH } from "#test/helpers/run-until-push.js";

type Tree = Record<string, string>;
const PRECHECK = "scripts/census-precheck.mjs", GATE = "test/catch-erasure-ratchet.test.ts";
const gateSource = readFileSync(join(REPO_ROOT, GATE), "utf8");
const BASE: Tree = {
  "package.json": JSON.stringify({ type: "module" }),
  "scripts/clock-signature-baseline.json": "{}",
  "scripts/fixture-copy-baseline.json": JSON.stringify({ gitInitSites: 0, gitInitFiles: 0, repoBuilderFunctionNames: 0, ledgerHelperNames: 0 }),
  "scripts/write-only-ledger-step-baseline.json": JSON.stringify({ writeOnly: [], recordOnly: { "kept.record": "a record" } }),
  "src/lib/log.ts": 'log("kept.record", {});\n',
  "src/lib/ops.ts": "export const ops = 1;\n",
  [GATE]: gateSource,
  "test/one.test.ts": "export {};\n",
};

const FILE = "src/lib/new-reader.ts";
const REFUSED = 'export async function read(load: () => Promise<string>) { try { return await load(); } catch { return null; } }\n';
const REPAIRED = 'export async function read(load: () => Promise<string>) { try { return await load(); } catch (error) { return { kind: "unreadable", reason: String(error) }; } }\n';

function write(dir: string, tree: Tree): void {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const worker = (text: string): WorkerResult => ({
  sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "test", effort: "test", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** One build up to its push, whose gate asks the census of the committed file. */
async function build(t: TestContext, shell: boolean, repairs: boolean) {
  const { dir: root } = ownedFixtureDir(t, "catch-erasure-build");
  const origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ scope: t });
  write(seed.dir, BASE);
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "the base");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const checkout = gitRepo({ cloneFrom: origin.dir, scope: t });
  checkout.git("config", "user.name", "fixture");
  checkout.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root, "repos"));
  renameSync(checkout.dir, join(root, "repos", "remudero"));
  write(root, { "tasks.yaml": `- id: D\n  title: a reader carries a read failure\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  origin: test\n  status: queued\n  files: [${FILE}]\n` });
  const prompts: string[] = [], judged: string[] = [], told: string[] = [];
  const spawn = async ({ cwd, prompt }: Parameters<typeof spawnWorker>[0]) => {
    prompts.push(prompt);
    if (prompts.length === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    if (prompts.length === 2) write(cwd, { [FILE]: REFUSED });
    // The worker runs the count its prompt asks for, with the tools it has, and repairs what that names.
    let missed = prompts.length > 2;
    if (shell && prompt.includes(`    ${SAVED_EDITS_COUNTS_COMMAND}`)) {
      const ran = spawnSync(process.execPath, [join(REPO_ROOT, PRECHECK), "--root", cwd, "--counts-only", "--uncommitted"], { cwd, encoding: "utf8" });
      told.push(ran.stderr);
      missed ||= ran.status !== 0;
    }
    if (missed && repairs) write(cwd, { [FILE]: REPAIRED });
    return worker("REPORT\nCOMMIT_MESSAGE: feat(ops): a reader carries a read failure\n");
  };
  let end: unknown;
  await withLiveWritesAllowed(() => runUntilPush("D", { spawn }, { root, installRoot: REPO_ROOT, claudeBin: "/bin/true",
    runPushGate: async () => ({ kind: "skipped", reason: "fixture" }),
    runGate: async (cwd) => {
      const text = readFileSync(join(cwd, FILE), "utf8");
      judged.push(text);
      const ran = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--import", pathToFileURL(join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs")).href,
        "--test-name-pattern", "PROPERTY no tracked src/.*bare-catch count exceeds", GATE], {
        cwd, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
      });
      assert.ifError(ran.error);
      const output = ran.stdout + ran.stderr;
      assert.match(output, /# tests 1\b/, output);
      const ok = ran.status === 0, summary = join(root, "summary.json");
      writeFileSync(summary, JSON.stringify({ ok, finishedAt: "2099-01-01T00:00:00.000Z",
        steps: [{ name: "catch-erasure-census", ok, detail: output }] }));
      return { exitCode: ok ? 0 : 1, summary: readGateSummary(summary, 0) };
    } })).catch((error: unknown) => { end = error; });
  assert.ok(existsSync(join(root, "state", "ledger.ndjson")), String(end));
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { prompts, judged, told, end: String(end), repairs: rows.filter((r) => r.step === "implement.preopen_continued").length,
    gates: rows.filter((r) => r.step === "implement.preopen_gate").map((r) => [r.result, r.failed]) };
}

test("W1-T19402: preopen:catch-erasure-census is prevented, not retried", async (t) => {
  const ran = await build(t, true, true);
  assert.deepEqual(ran.judged, [REPAIRED], `the worker carried the reason before the gate looked; ${ran.end}`);
  assert.deepEqual(ran.gates, [["pass", []]], ran.end);
  assert.equal(ran.repairs, 0, "no second model round is spent");
  assert.match(ran.told.join(""), /catch-erasure: src\/lib\/new-reader\.ts: 1 bare catch/);
  assert.match(ran.end, new RegExp(STOP_AT_PUSH), "the build goes on to its push");
});

test("W1-T19402: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const ran = await build(t, false, true);
  assert.deepEqual(ran.judged, [REFUSED, REPAIRED], ran.end);
  assert.deepEqual(ran.gates, [["fail", ["catch-erasure-census"]], ["pass", []]], ran.end);
  assert.equal(ran.repairs, 1);
  assert.ok(ran.prompts.at(-1)!.includes("new-reader.ts"), "the worker is told which reader");

  const left = await build(t, true, false);
  assert.match(left.told.join(""), /catch-erasure: src\/lib\/new-reader\.ts: 1 bare catch/, "the early check warned but the worker left the failure");
  assert.deepEqual(left.gates.map(([result]) => result), ["fail", "fail"], "an erasure the worker leaves is refused each time, never hidden");
});

test("the saved-edits count preserves the census's bare-catch recognition and inherited failures", () => {
  const ask = (head: string, base = "", allowed = 0) => {
    const baseline = `const BASELINE_BARE_CATCH_COUNTS: Record<string, number> = { "${FILE}": ${allowed} };`;
    return evaluateCensusPrecheck({ changed: [FILE], measuredFiles: [], testFiles: [], srcFiles: [],
      readHead: (path: string) => path === FILE ? head : path === GATE ? baseline : null,
      readBase: (path: string) => path === FILE ? base : path === GATE ? baseline : null,
    }).filter((line: string) => line.startsWith("catch-erasure:"));
  };
  assert.equal(ask(REFUSED).length, 1);
  assert.equal(ask("work().catch(() => null)").length, 1);
  assert.equal(ask("work().catch(error => { return null; })").length, 1);
  for (const body of ['throw error;', 'log(String(error)); return null;', 'return { reason: String(error) };',
    'const reason = String(error); return { reason };', '/* missing and failed both mean skip here */ return null;']) {
    assert.deepEqual(ask(`try { work(); } catch (error) { ${body} }`), [], body);
  }
  assert.deepEqual(ask(REFUSED, REFUSED), [], "inherited debt belongs to main");
  assert.deepEqual(ask(REFUSED, "", 1), [], "an existing allowance is preserved");
  assert.equal(ask(REFUSED + REFUSED, REFUSED, 1).length, 1, "growth above the allowance is refused");
});
