// W1-T19586: a build finds two git-ignored text files in its checkout that say what each source file is for, what it
// exports and who imports it. Its prompt says only where they are, and half of the tasks work without them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { CODE_MAP_ARM, CODE_MAP_DIR, prepareCodeMapLine, readFileFacts, renderCodeMapLine } from "#src/lib/code-map.js";
import type { Config } from "#src/lib/config.js";
import { systemClock } from "#src/lib/clock.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { implementPromptParts, renderImplementPromptWithParts } from "#src/lib/prompt-render.js";
import type { GitHub } from "#src/lib/status.js";
import { taskArmWithheld } from "#src/lib/task-arm.js";
import type { SpawnWorkerArgs, WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runTask } from "#test/helpers/run-task-test.js";

const withheld = (id: string): boolean => taskArmWithheld({ taskId: id, ...CODE_MAP_ARM });
const ids = Array.from({ length: 1000 }, (_, i) => `W1-T${i}`);
const MAPPED = ids.find((id) => !withheld(id))!;
const UNMAPPED = ids.find(withheld)!;

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "p", imports: { "#src/*": "./src/*", "#both": { types: "./src/none.ts", default: "./src/tool.mjs" } } }),
  "src/clock.ts": "// src/clock.ts — The one place that reads the time. Everything else asks it.\nexport const now = (): number => 1;\nexport type Clock = typeof now;\n",
  "src/plain.ts": "import { now } from \"./clock.js\";\nexport { now as later };\nexport default now;\n",
  "src/lazy.ts": "export const load = async () => import(\"./clock.js\");\n",
  "src/data.json": "{}\n",
  "src/tool.mjs": "#!/usr/bin/env node\nimport data from \"./data.json\" with { type: \"json\" };\nconsole.log(data);\n",
  "test/clock.test.ts": "import { now } from \"#src/clock.js\";\nimport \"#both\";\n// import \"#src/plain.js\";\nconst made = 'import { x } from \"../src/plain.js\";';\nvoid now; void made;\n",
  "bin/run": "#!/bin/sh\n",
  "ops/deploy.sh": "echo hi\n",
  "docs/readme.md": "# no source\n",
};

function put(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A repository, a build's own worktree of it, and an empty state directory. */
function fixture(t: TestContext, files = FILES) {
  const repo = gitRepo({ scope: t, kind: "code-map" });
  put(repo.dir, files);
  if (files["bin/run"] !== undefined) chmodSync(join(repo.dir, "bin/run"), 0o755);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "files");
  const root = ownedFixtureDir(t, "code-map-state").dir;
  const worktree = repo.addWorktree(join(root, "wt"), "build");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const prepare = (id = MAPPED, git?: Parameters<typeof prepareCodeMapLine>[1]["git"]) => prepareCodeMapLine({ id },
    { stateDir: join(root, "state"), worktreePath: worktree.dir, repo: "acme/thing", ...(git === undefined ? {} : { git }) },
    (step, fields) => rows.push({ step, ...fields }));
  const cache = join(root, "state", "cache", "code-map", "v1", "acme%2Fthing");
  return { repo, worktree, rows, prepare, cache, map: join(worktree.dir, CODE_MAP_DIR) };
}

const grep = (dir: string, pattern: string): string[] =>
  execFileSync("grep", ["-rh", "--", pattern, dir], { encoding: "utf8" }).trim().split("\n").sort();

test("W1-T19586 criterion 1: one grep for a file prints its purpose, its exports and every importer", async (t) => {
  const f = fixture(t);
  await f.prepare();
  assert.deepEqual(grep(f.map, "^src/clock.ts"), [
    "src/clock.ts <- src/lazy.ts",
    "src/clock.ts <- src/plain.ts",
    "src/clock.ts <- test/clock.test.ts",
    "src/clock.ts | The one place that reads the time. | 3 lines | importers: 3 | exports: now, Clock",
  ]);
  assert.deepEqual(readFileSync(join(f.map, "files.txt"), "utf8").trim().split("\n"), [
    "bin/run",
    "ops/deploy.sh",
    "src/clock.ts | The one place that reads the time. | 3 lines | importers: 3 | exports: now, Clock",
    "src/lazy.ts | no purpose stated | 1 lines | importers: 0 | exports: load",
    "src/plain.ts | no purpose stated | 3 lines | importers: 0 | exports: later, default",
    "src/tool.mjs | no purpose stated | 3 lines | importers: 1 | exports: none",
    "test/clock.test.ts | no purpose stated | 5 lines | importers: 0 | exports: none",
  ], "an import in a comment or a string is none, and a file whose language is not read has its path only");
  assert.deepEqual(grep(f.map, "^src/data.json"), ["src/data.json <- src/tool.mjs"]);
  assert.deepEqual(grep(f.map, "^src/tool.mjs <- "), ["src/tool.mjs <- test/clock.test.ts"], "a conditional alias reaches the file that exists");
});

test("W1-T19586 criterion 2: the prompts name the map in one line and never carry its contents", async (t) => {
  const line = renderCodeMapLine(MAPPED);
  assert.equal(line.includes("\n"), false);
  assert.match(line, /grep `\^<path>` in \.rmd-map\/files\.txt/);
  assert.match(line, /grep `\^<path> <- ` in \.rmd-map\/edges\.txt/);
  assert.match(line, /The source is the authority/);

  const mapped = await build(t, MAPPED);
  assert.equal(mapped.prompts.length, 2, "a recon and a build ran");
  for (const prompt of mapped.prompts) {
    assert.equal(prompt.split(line).length, 2, "the line stands in the prompt once");
    assert.equal(prompt.includes("importers: "), false, "nothing the map holds is in the prompt");
  }
  assert.deepEqual(mapped.mapAtSpawn, ["edges.txt", "files.txt"], "the worker finds the map in its own checkout");
  assert.deepEqual(mapped.rows.map((row) => [row.step, row.arm]), [["code_map.staged", "offered"]], "one row for the whole run");

  const unmapped = await build(t, UNMAPPED);
  assert.equal(unmapped.prompts.length, 2);
  assert.equal(unmapped.prompts.some((prompt) => prompt.includes(CODE_MAP_DIR)), false);
  assert.equal(unmapped.mapAtSpawn, null);
  assert.deepEqual(unmapped.rows.map((row) => [row.step, row.arm]), [["code_map.staged", "withheld"]]);
});

test("W1-T19586 criterion 3: half of the tasks work without the map and the row records the side", async (t) => {
  const share = ids.filter(withheld).length / ids.length;
  assert.ok(share > 0.45 && share < 0.55, `${share} of the tasks are left without a map`);
  const f = fixture(t);
  assert.equal(await f.prepare(UNMAPPED), "");
  assert.equal(existsSync(f.map), false, "nothing is built for a task that works without the map");
  assert.equal(await f.prepare(MAPPED), renderCodeMapLine(MAPPED));
  assert.equal(await f.prepare(MAPPED), renderCodeMapLine(MAPPED), "a second run of the task falls on the same side");
  const drawn = { arm_unit: "task", arm_epoch: "code-map-v1", arm_share: 0.5 };
  assert.deepEqual(f.rows[0], { step: "code_map.staged", arm: "withheld", ...drawn });
  const [, first, second] = f.rows;
  const bytes = ["files.txt", "edges.txt"].reduce((sum, name) => sum + readFileSync(join(f.map, name)).length, 0);
  assert.ok(typeof first!.build_ms === "number");
  assert.deepEqual({ ...first, build_ms: 0 }, {
    step: "code_map.staged", arm: "offered", ...drawn, tree_sha: f.worktree.git("rev-parse", "HEAD^{tree}"), files: 7, edges: 5, bytes,
    build_ms: 0, cache_hit: false, files_read: 6, configs_unread: 0, kept: true,
  });
  assert.deepEqual({ ...second, build_ms: 0 }, { ...first, build_ms: 0, cache_hit: true, files_read: 0 });
});

test("W1-T19586 criterion 4: a map in the worktree is invisible to git status", async (t) => {
  const f = fixture(t);
  await f.prepare();
  assert.equal(existsSync(join(f.map, "files.txt")), true, "control: the map is there");
  assert.equal(f.worktree.git("status", "--porcelain", "--untracked-files=all"), "");
  put(f.worktree.dir, { "src/new.ts": "export {};\n" });
  f.worktree.git("add", "-A");
  assert.equal(f.worktree.git("diff", "--cached", "--name-only"), "src/new.ts", "a commit of everything takes the work and not the map");
});

test("W1-T19586 criterion 5: a map that can't be built leaves the prompt as before and records why", async (t) => {
  const f = fixture(t);
  put(f.worktree.dir, { [`${CODE_MAP_DIR}/files.txt`]: "half\n" });
  const line = await f.prepare(MAPPED, () => Promise.reject(new Error("git is away")));
  assert.equal(line, "");
  assert.equal(existsSync(f.map), false, "no half-written map stays behind");
  const [task] = parseTasksFromYaml(`- {id: ${MAPPED}, title: t, repo: remudero, type: implement, verify: auto, status: queued, attempts: 0}`, "test");
  const before = renderImplementPromptWithParts(task!, "", "run");
  assert.deepEqual(renderImplementPromptWithParts(task!, "", "run", "", "", "", "", false, "", "", "", "pointer", line), before);
  const withLine = renderImplementPromptWithParts(task!, "", "run", "", "", "", "", false, "", "", "", "pointer", "- the line");
  assert.equal(withLine.prompt, before.prompt.replace("\n\n# TASK", "\n- the line\n\n# TASK"), "the line is all that a map adds");
  assert.deepEqual(implementPromptParts(task!, "", "run", "", "", "", "", false, "", "", "", "- the line").at(-1), { name: "code_map", value: "- the line" });

  const outside = ownedFixtureDir(t, "code-map-no-git").dir;
  const rows: unknown[] = [];
  const notAFolder = join(outside, "file");
  writeFileSync(notAFolder, "");
  for (const worktreePath of [outside, notAFolder]) {
    assert.equal(await prepareCodeMapLine({ id: MAPPED }, { stateDir: outside, worktreePath, repo: "acme/thing" }, (step, fields) => rows.push([step, fields.reason])), "");
  }
  assert.deepEqual([f.rows.map((row) => [row.step, row.arm, row.reason]), rows],
    [[["code_map.unavailable", "offered", "git is away"]], Array(2).fill(["code_map.unavailable", "git exclude not written"])],
    "a place with no repository, and one where not even the clean-up can work, only lose the map");
});

test("a new tree's map reads only the files that changed, and says the same as one read from nothing", async (t) => {
  const f = fixture(t);
  await f.prepare();
  put(f.worktree.dir, { "src/lazy.ts": "export const load = 1;\n", "src/late.ts": "import \"./clock.js\";\n" });
  f.worktree.git("add", "-A");
  f.worktree.git("commit", "--quiet", "-m", "one change");
  await f.prepare();
  assert.equal(f.rows[1]!.files_read, 3, "two new texts, and package.json for its aliases");
  const warm = grep(f.map, "");
  const cold = fixture(t, { ...FILES, "src/lazy.ts": "export const load = 1;\n", "src/late.ts": "import \"./clock.js\";\n" });
  await cold.prepare();
  assert.equal(cold.rows[0]!.files_read, 7, "control: with nothing kept, every file is read");
  assert.deepEqual(warm, grep(cold.map, ""));
  assert.deepEqual(grep(f.map, "^src/clock.ts <- "), ["src/clock.ts <- src/late.ts", "src/clock.ts <- src/plain.ts", "src/clock.ts <- test/clock.test.ts"]);
});

test("the map is the commit's, whatever the working files hold", async (t) => {
  const f = fixture(t);
  put(f.worktree.dir, { "src/clock.ts": "export const changed = 1;\n" });
  await f.prepare();
  assert.match(grep(f.map, "^src/clock.ts |")[0]!, /exports: now, Clock$/);
});

test("four trees are kept, and one that can't be read or kept costs only time", async (t) => {
  const f = fixture(t);
  for (let n = 1; n <= 6; n++) {
    put(f.worktree.dir, { "src/lazy.ts": `export const load = ${n};\n` });
    f.worktree.git("commit", "--quiet", "-am", `change ${n}`);
    await f.prepare();
    const second = systemClock.now() / 1000 - 100 + n;
    utimesSync(join(f.cache, f.worktree.git("rev-parse", "HEAD^{tree}")), second, second);
  }
  assert.equal(readdirSync(f.cache).length, 4, "the oldest trees are dropped and no partial one is left");
  const newest = join(f.cache, f.worktree.git("rev-parse", "HEAD^{tree}"));
  writeFileSync(join(newest, "facts.json"), "{");
  writeFileSync(join(newest, "about.json"), "{");
  await f.prepare();
  const row = f.rows.at(-1)!;
  assert.deepEqual([row.step, row.cache_hit, row.files_read, row.kept], ["code_map.staged", false, 2, false],
    "the tree before it answers for all but the one changed file; its own folder is in the way, so this one is not kept");
  assert.equal(readdirSync(f.cache).length, 4);
});

test("git that answers with another file's text gives no map, and a cache that can't be listed gives none either", async (t) => {
  const f = fixture(t);
  const sha = "a".repeat(40);
  const answers: Record<string, string> = { "rev-parse": `${sha}\n`, "ls-tree": `100644 blob ${sha}       3\ta.ts\0`, "cat-file": `${"b".repeat(40)} blob 3\nabc\n` };
  const wrong = await f.prepare(MAPPED, async ([command]) => answers[command!]!);
  assert.deepEqual([wrong, f.rows[0]!.step, /^git did not return /.test(String(f.rows[0]!.reason))], ["", "code_map.unavailable", true]);
  mkdirSync(dirname(f.cache), { recursive: true });
  writeFileSync(f.cache, "a file where the folder belongs");
  assert.equal(await f.prepare(), "");
  assert.match(String(f.rows[1]!.reason), /ENOTDIR/);
});

test("tsconfig paths resolve through what the config extends or references, and a broken config is counted", async (t) => {
  const f = fixture(t, {
    "tsconfig.base.json": "{\n  // shared\n  \"compilerOptions\": { \"paths\": { \"@lib/*\": [\"./gone/*\", \"./lib/*\"], \"@one\": [\"./lib/one\"], }, },\n}\n",
    "app/tsconfig.json": JSON.stringify({ extends: ["../tsconfig.base", "some-package/tsconfig"], references: [{ path: "./tsconfig.app.json" }, { path: ".." }, null] }),
    "app/tsconfig.app.json": JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { baseUrl: "src", paths: { "@/*": ["./*"] } } }),
    "app/src/page.tsx": "import { a } from \"@/ui/button\";\nimport \"@lib/two\";\nimport \"@one\";\nimport \"ui/bare\";\nimport \"react\";\nimport \"node:fs\";\nimport \"@one/more\";\nimport \"./page\";\nconst b = require(\"./ui\");\n",
    "app/src/ui/button.tsx": "export default function Button() {}\n",
    "app/src/ui/index.ts": "export * from \"./button.jsx\";\nexport * as all from \"./button\";\n",
    "app/src/ui/bare.ts": "",
    "lib/one.ts": "export {};",
    "lib/two.ts": "export {};\n",
    "broken/package.json": "{ not json",
    "broken/a.ts": "import \"#x\";\n",
    "empty/package.json": "null",
    "empty/a.ts": "import \"#x\";\n",
  });
  symlinkSync("one.ts", join(f.worktree.dir, "lib/link.ts"));
  f.worktree.git("add", "-A");
  f.worktree.git("commit", "--quiet", "-m", "link");
  await f.prepare();
  assert.deepEqual(readFileSync(join(f.map, "edges.txt"), "utf8").trim().split("\n"), [
    "app/src/ui/bare.ts <- app/src/page.tsx",
    "app/src/ui/button.tsx <- app/src/page.tsx",
    "app/src/ui/button.tsx <- app/src/ui/index.ts",
    "app/src/ui/index.ts <- app/src/page.tsx",
    "lib/one.ts <- app/src/page.tsx",
    "lib/two.ts <- app/src/page.tsx",
  ]);
  assert.equal(f.rows[0]!.configs_unread, 1);
  assert.deepEqual(grep(f.map, "^lib/"), ["lib/one.ts <- app/src/page.tsx", "lib/one.ts | no purpose stated | 1 lines | importers: 1 | exports: none",
    "lib/two.ts <- app/src/page.tsx", "lib/two.ts | no purpose stated | 1 lines | importers: 1 | exports: none"], "a link has no line of its own");
  assert.deepEqual(grep(f.map, "^app/src/ui/index.ts |"), ["app/src/ui/index.ts | no purpose stated | 2 lines | importers: 1 | exports: *, all"]);
  assert.equal(grep(f.map, "^app/src/ui/bare.ts |")[0], "app/src/ui/bare.ts | no purpose stated | 0 lines | importers: 1 | exports: none");
});

test("a file's purpose is the first sentence that says what the file is for", () => {
  const cases: Array<[string, string | null]> = [
    ["/**\n * test/x.ts — Reads the clock, e.g. now. Then more.\n */\nexport {};", "Reads the clock, e.g. now."],
    ["#!/usr/bin/env node\n\"use client\";\n// eslint-disable-next-line\n\n// A panel\n// of figures\ncode();", "A panel of figures"],
    ["/* Copyright 2026 Someone. All rights. */\n// Says hello.\ncode();", "Says hello."],
    ["// W1-T5, W1-T6. Keeps a thing.\ncode();", "Keeps a thing."],
    ["import a from \"a\";\nimport { b,\n c } from 'b';\n\n/** What this file is. */\n\ncode();", "What this file is."],
    ["import a from \"a\";\n/** What this constant is. */\nexport const x = 1;", null],
    ["export const x = 1;\n// Later.", null],
    ["// W1-T5\n", null],
    ["", null],
  ];
  for (const [text, purpose] of cases) assert.equal(readFileFacts("test/x.ts", text).purpose, purpose, text);
});

test("every form of export is named once", () => {
  const { exports } = readFileFacts("x.ts", [
    "export async function a() {}", "export function* b() {}", "export abstract class C {}", "export declare const d: 1;", "export const enum E {}",
    "export interface F {}", "export type G = 1;", "export type { H, I as J } from \"h\";", "export { k, type L, m as default, } from \"k\";", "export let n, o;",
    "const text = \"\\\nexport const no = 1;\";", "export namespace P {}", "export default class {}",
  ].join("\n"));
  assert.deepEqual(exports, ["a", "b", "C", "d", "E", "F", "G", "H", "J", "k", "L", "default", "n", "P"]);
});

test("no line is longer than a search tool shows, and the exports that don't fit go on under the same path", async (t) => {
  const names = Array.from({ length: 60 }, (_, i) => `exportedNumber${i}`);
  const f = fixture(t, { "big.ts": `// ${"Many words ".repeat(40)}\n${names.map((name) => `export const ${name} = 1;`).join("\n")}\n` });
  await f.prepare();
  const lines = grep(f.map, "^big.ts");
  assert.ok(lines.length > 1);
  assert.deepEqual(lines.filter((line) => line.length > 400), []);
  const shown = lines.flatMap((line) => line.split("exports: ")[1]!.split(", ")).sort();
  assert.deepEqual(shown, [...names].sort(), "every name is there once");
  assert.equal(f.rows[0]!.files, 1, "one file, on however many lines");
  assert.match(lines.find((line) => line.includes("lines |"))!, / Many … \| 61 lines/);
});

const github: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const said = (text: string): WorkerResult => ({
  sessionId: "s", costUsd: 0, numTurns: 0, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
  model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** One real build of a task with a stand-in worker: what its two prompts said and what lay in its checkout. */
async function build(t: TestContext, id: string) {
  const root = ownedFixtureDir(t, "code-map-run").dir;
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, `- {id: ${id}, title: read a map, repo: remudero, type: implement, verify: auto, risk: medium, files: [src/clock.ts], origin: test, status: queued}\n`);
  const origin = gitRepo({ scope: t, bare: true, kind: "code-map-origin" });
  const seed = gitRepo({ scope: t, kind: "code-map-seed" });
  put(seed.dir, FILES);
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "files");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "HEAD:main");
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "code-map-checkout" });
  checkout.git("config", "user.email", "code-map@example.invalid");
  checkout.git("config", "user.name", "code-map");
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(checkout.dir, join(root, "repos", "remudero"));
  const gh = ghShim([
    { when: "/check-runs", stdout: '{"check_runs":[{"name":"ci","status":"completed","conclusion":"failure"}]}' },
    { when: "/status", stdout: '{"state":"failure","statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify({ number: 1, state: "open", merged: false, head: { sha: "deadbee", ref: "run" } }) },
    { when: "body", stdout: '{"body":""}' },
  ], { kind: "code-map-gh" }).dir;
  const path = process.env.PATH;
  process.env.PATH = `${gh}:${path}`;
  const prompts: string[] = [];
  let mapAtSpawn: string[] | null = null;
  const spawn: typeof spawnWorker = async (args: SpawnWorkerArgs) => {
    prompts.push(args.prompt);
    const map = join(args.cwd!, CODE_MAP_DIR);
    mapAtSpawn = existsSync(map) ? readdirSync(map).sort() : null;
    return said(prompts.length === 1 ? "RECON REPORT\nOBSERVED: -\nINFERRED: -\nCOULDN'T-VERIFY: -\n" : "REPORT\nnothing to do\n");
  };
  const { withLiveWritesAllowed } = await import("#src/lib/live-write-guard.js");
  try {
    await withLiveWritesAllowed(() => runTask(id, {
      skipGitSync: true, planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config, github, spawn,
      containmentExec: (token) => Promise.resolve({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: () => Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    }));
  } finally { process.env.PATH = path; }
  // ledger-read-intent: live
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => String(row.step).startsWith("code_map."));
  return { prompts, mapAtSpawn: mapAtSpawn as string[] | null, rows };
}
