/**
 * W1-T19397: an exported constant named like a bound says which kind of bound it is. The census that asks ran for the first
 * time in the gate, so a build that left one out was sent back for a whole round. The count a build worker runs on its own
 * edits (W1-T19382) now asks the same rule.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { CHECK_EDITS_COMMAND } from "#src/lib/compaction.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readGateSummary } from "#src/lib/preopen-gate.js";
import type { spawnWorker, WorkerResult } from "#src/lib/worker.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { boundDeclarations } from "#scripts/bound-kind.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { evaluateCensusPrecheck } from "#scripts/census-precheck.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runUntilPush, STOP_AT_PUSH } from "#test/helpers/run-until-push.js";

type Tree = Record<string, string>;
const LIST = "scripts/bound-kind-baseline.json";
const list = (...grandfathered: string[]): Tree => ({ [LIST]: JSON.stringify({ grandfathered }) });
const BASE: Tree = {
  "package.json": JSON.stringify({ type: "module" }),
  "scripts/census-precheck.mjs": "// the real script runs from this repository\n",
  "scripts/clock-signature-baseline.json": "{}",
  "scripts/fixture-copy-baseline.json": JSON.stringify({ gitInitSites: 0, gitInitFiles: 0, repoBuilderFunctionNames: 0, ledgerHelperNames: 0 }),
  "scripts/write-only-ledger-step-baseline.json": JSON.stringify({ writeOnly: [], recordOnly: { "kept.record": "a record" } }),
  "src/lib/log.ts": 'log("kept.record", {});\n',
  "src/lib/ops.ts": "export const ops = 1;\n",
  "test/one.test.ts": "export {};\n",
  ...list(),
};

/** PR 24577's round: its build exported this name, which only looks like a bound, and its repair dropped the export. */
const FILE = "src/lib/ops.ts";
const REPAIRED = 'const OPS_FEEDBACK_RECAPTURED_STEP = "ops.feedback";\nexport const ops = OPS_FEEDBACK_RECAPTURED_STEP;\n';
const REFUSED = `export ${REPAIRED}`;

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
  const { dir: root } = ownedFixtureDir(t, "bound-kind-build");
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
  write(root, { "tasks.yaml": `- id: D\n  title: an alert is filed again\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  origin: test\n  status: queued\n  files: [${FILE}]\n` });
  const prompts: string[] = [], judged: string[] = [], told: string[] = [];
  const spawn = async ({ cwd, prompt }: Parameters<typeof spawnWorker>[0]) => {
    prompts.push(prompt);
    if (prompts.length === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    if (prompts.length === 2) write(cwd, { [FILE]: REFUSED });
    // The worker runs the count its prompt asks for, with the tools it has, and repairs what that names.
    let missed = prompts.length > 2;
    if (shell && prompt.includes(`    ${CHECK_EDITS_COMMAND}`)) {
      const ran = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/check-edits.mjs"), "--root", cwd], { cwd, encoding: "utf8" });
      told.push(ran.stdout);
      missed ||= ran.status !== 0;
    }
    if (missed && repairs) write(cwd, { [FILE]: REPAIRED });
    return worker("REPORT\nCOMMIT_MESSAGE: feat(ops): an alert is filed again\n");
  };
  let end: unknown;
  await withLiveWritesAllowed(() => runUntilPush("D", { spawn }, { root, installRoot: REPO_ROOT, claudeBin: "/bin/true",
    runPushGate: async () => ({ kind: "skipped", reason: "fixture" }),
    runGate: async (cwd) => {
      const text = readFileSync(join(cwd, FILE), "utf8");
      judged.push(text);
      const found = boundDeclarations(FILE, text) as { name: string; declaresKind: boolean }[];
      const ok = found.every((bound) => bound.declaresKind), summary = join(root, "summary.json");
      writeFileSync(summary, JSON.stringify({ ok, finishedAt: "2099-01-01T00:00:00.000Z",
        steps: [{ name: "bound-kind-census", ok, detail: `undeclared, non-grandfathered bound(s): ${found.map((bound) => bound.name).join(", ")}` }] }));
      return { exitCode: ok ? 0 : 1, summary: readGateSummary(summary, 0) };
    } })).catch((error: unknown) => { end = error; });
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { prompts, judged, told, end: String(end), repairs: rows.filter((r) => r.step === "implement.preopen_continued").length,
    gates: rows.filter((r) => r.step === "implement.preopen_gate").map((r) => [r.result, r.failed]) };
}

test("W1-T19397: preopen:bound-kind-census is prevented, not retried", async (t) => {
  const ran = await build(t, true, true);
  assert.deepEqual(ran.judged, [REPAIRED], `the worker settled the name before the gate looked; ${ran.end}`);
  assert.deepEqual(ran.gates, [["pass", []]], ran.end);
  assert.equal(ran.repairs, 0, "no second model round is spent");
  assert.match(ran.told.join(""), /grows 1 census count\(s\) CI will refuse:\n {2}bound-kind: src\/lib\/ops\.ts:OPS_FEEDBACK_RECAPTURED_STEP does not say which kind/);
  assert.match(ran.end, new RegExp(STOP_AT_PUSH), "the build goes on to its push");
});

test("W1-T19397: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const ran = await build(t, false, true);
  assert.deepEqual(ran.judged, [REFUSED, REPAIRED], ran.end);
  assert.deepEqual(ran.gates, [["fail", ["bound-kind-census"]], ["pass", []]], ran.end);
  assert.equal(ran.repairs, 1);
  assert.ok(ran.prompts.at(-1)!.includes("OPS_FEEDBACK_RECAPTURED_STEP"), "the worker is told which constant");

  const left = await build(t, true, false);
  assert.deepEqual(left.gates.map(([result]) => result), ["fail", "fail"], "a constant the worker leaves is refused each time, never hidden");
});

test("the count names a bound a change leaves undeclared and a baseline row it leaves stale, never main's own", () => {
  const ask = (base: Tree, change: Record<string, string | null>) => {
    const head: Record<string, string | null> = { ...base, ...change };
    return (evaluateCensusPrecheck({ changed: Object.keys(change), measuredFiles: [], testFiles: [], srcFiles: [],
      readHead: (path: string) => head[path] ?? null, readBase: (path: string) => base[path] ?? null }) as string[])
      .filter((line) => line.startsWith("bound-kind: ")).map((line) => line.replace(/ — .*/, "").slice("bound-kind: ".length));
  };
  const A = "src/a.ts", bare = "export const A_MAX = 1;\n", said = `/** BACKSTOP: a stop. */\n${bare}`, row = `${A}:A_MAX`;
  const undeclared = [`${row} does not say which kind of bound it is`];
  assert.deepEqual(ask(list(), { [A]: bare }), undeclared);
  assert.deepEqual(ask(list(), { [A]: said, "test/a.ts": bare, "src/a.md": bare }), [], "a bound that says its kind, and a file the census does not read");
  assert.deepEqual(ask({ ...list(row), [A]: bare }, { [A]: `${bare}export const b = 1;\n` }), [], "a listed bound stays listed");
  assert.deepEqual(ask({ ...list(), [A]: said }, { [A]: bare }), undeclared, "a shortened comment that lost the word");
  assert.deepEqual(ask({ ...list(row), [A]: bare }, { [A]: said }), [`${LIST} lists ${row}, which now says its kind`]);
  assert.deepEqual(ask({ ...list(row), [A]: bare }, { [A]: null }), [`${LIST} lists ${row}, which is gone`]);
  assert.deepEqual(ask({ ...list(row), [A]: bare }, list()), undeclared, "a row taken out while its bound is still undeclared");
  assert.deepEqual(ask({ ...list(), [A]: bare }, { [A]: `${bare}// more\n` }), [], "main's own undeclared bound is not this change's");
  assert.deepEqual(ask({}, { [A]: bare }), [], "a tree with no list is not asked");
});
