import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { parseSync } from "@swc/core";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Entry = { name: string; source: string };
const { buildChildEntries, CHILD_ENTRIES, OUT_DIR, WORKER_ENTRIES } = createRequire(import.meta.url)("#scripts/build-child-entries.mjs") as {
  buildChildEntries(options: { root: string; entries: Entry[]; workers: string[]; outDir: string; layoutDir: string; packages?: "bundle" | "external" }): Promise<unknown>;
  CHILD_ENTRIES: readonly Entry[];
  OUT_DIR: string;
  WORKER_ENTRIES: readonly string[];
};

const runTask = CHILD_ENTRIES.find(entry => entry.name === "run-task")!;
const publisher = "test/review/live-review-publisher-has-server-identity.test.ts";
const escalation = "test/a-proof-run-that-cannot-load-is-not-unmet.test.ts";

function isolatedStore(t: { after(cleanup: () => void): void }) {
  const store = mkdtempSync(join(tmpdir(), "rmd-bundled-review-"));
  t.after(() => rmSync(store, { recursive: true, force: true }));
  const outDir = join(store, OUT_DIR);

  // Runtime assets retain their installed package layout. The isolated bundle has no yaml,
  // acorn, zod, or other JS dependencies available through an ancestor node_modules.
  for (const pkg of ["@anthropic-ai/claude-agent-sdk", "@swc/core", "playwright", "tsx"]) {
    const link = join(store, "node_modules", pkg);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(REPO_ROOT, "node_modules", pkg), link, "dir");
  }
  for (const path of ["src", "plan", "scripts", "test", "package.json"]) {
    symlinkSync(join(REPO_ROOT, path), join(store, path));
  }
  const plan = join(store, "tasks.yaml");
  writeFileSync(plan, "[]\n");
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: store, XDG_CONFIG_HOME: join(store, ".config"),
    NODE_OPTIONS: "", NODE_PATH: "", NODE_V8_COVERAGE: "",
  };
  delete env.NODE_TEST_CONTEXT;
  const bundle = (name: string) => join(outDir, `${name}.mjs`);
  const lintArgs = [bundle("run-task"), "lint-plan", "--offline", "--all", "--plan", plan, "--repo-root", store];
  return { store, outDir, plan, env, bundle, lintArgs };
}

describe("test/worker/a-bundled-review-loads-the-modules-it-defers.test.ts", { concurrency: false }, () => {
  let fixture: ReturnType<typeof isolatedStore>;
  let cleanup: (() => void) | undefined;
  before(() => {
    fixture = isolatedStore({ after: hook => { cleanup = hook; } });
  });
  after(() => cleanup?.());

  const publisherEntry = { name: "publisher", source: publisher };
  const escalationEntry = { name: "escalation", source: escalation };
  const publisherTest = "the default publisher reader confirms the existing review without rejudging or reposting";
  const escalationTest = "cannot-evaluate posts pending and escalates once for the same head";
  const testArgs = (name: string, title: string) =>
    ["--test", "--test-reporter=spec", `--test-name-pattern=${title}`, fixture.bundle(name)];

  test("W1-T20334 criterion 3: the default publisher and escalation bundles pass their named tests from the same isolated store", async () => {
    const { store, outDir, env, lintArgs } = fixture;
    const entries = [runTask, publisherEntry, escalationEntry];
    await buildChildEntries({ root: REPO_ROOT, entries, workers: [], outDir, layoutDir: OUT_DIR });
    for (const [args, expected] of [
      [lintArgs, "rmd lint-plan: 0 task(s) checked"],
      [testArgs(publisherEntry.name, publisherTest), `✔ ${publisherTest}`],
      [testArgs(escalationEntry.name, escalationTest), `✔ ${escalationTest}`],
    ] as const) {
      const child = spawnSync(process.execPath, args, {
        cwd: store, env, encoding: "utf8", timeout: 30_000,
      });
      const output = child.stdout + child.stderr;
      assert.ifError(child.error);
      assert.equal(child.status, 0, output);
      assert.ok(output.includes(expected), output);
    }
  });

  async function assertExternalBundleFails(entry: Entry, title: string) {
    const { store, outDir, env } = fixture;
    await buildChildEntries({ root: REPO_ROOT, entries: [entry], workers: [], outDir, layoutDir: OUT_DIR, packages: "external" });
    const child = spawnSync(process.execPath, testArgs(entry.name, title), {
      cwd: store, env, encoding: "utf8", timeout: 30_000,
    });
    const output = child.stdout + child.stderr;
    assert.ifError(child.error);
    assert.equal(child.signal, null, output);
    assert.notEqual(child.status, 0, output);
    assert.match(output, /Error \[ERR_MODULE_NOT_FOUND\]: Cannot find package 'yaml'/, output);
  }

  test("W1-T20334 criterion 1: the external publisher bundle fails with ERR_MODULE_NOT_FOUND from the isolated store", async () => {
    await assertExternalBundleFails(publisherEntry, publisherTest);
  });

  test("W1-T20334 criterion 2: the external escalation bundle fails with ERR_MODULE_NOT_FOUND from the isolated store", async () => {
    await assertExternalBundleFails(escalationEntry, escalationTest);
  });
});

test("W1-T20113 criterion 1: the packages-external run-task bundle keeps yaml as a bare import", async t => {
  const { outDir, bundle } = isolatedStore(t);
  await buildChildEntries({ root: REPO_ROOT, entries: [runTask], workers: [], outDir, layoutDir: OUT_DIR, packages: "external" });
  const ast = parseSync(readFileSync(bundle("run-task"), "utf8"), { syntax: "ecmascript" });
  assert.ok(ast.body.some(node => node.type === "ImportDeclaration" && node.source.value === "yaml"),
    "the production builder must leave a bare yaml import when packages is external");
});

test("W1-T20113 criterion 2: the external variant fails to load yaml with ERR_MODULE_NOT_FOUND from the isolated store", async t => {
  const { store, outDir, env, lintArgs } = isolatedStore(t);
  await buildChildEntries({ root: REPO_ROOT, entries: [runTask], workers: [], outDir, layoutDir: OUT_DIR, packages: "external" });
  const child = spawnSync(process.execPath, lintArgs, {
    cwd: store, env, encoding: "utf8", timeout: 30_000,
  });
  const output = child.stdout + child.stderr;
  assert.ifError(child.error);
  assert.equal(child.signal, null, output);
  assert.notEqual(child.status, 0, output);
  assert.match(output, /ERR_MODULE_NOT_FOUND/);
  assert.match(output, /Cannot find package 'yaml'/);
  assert.ok(!output.includes("rmd lint-plan: 0 task(s) checked"), output);
});

test("W1-T20113 criterion 3: a default build without packages still lints from the store", async t => {
  const { store, outDir, env, lintArgs } = isolatedStore(t);
  await buildChildEntries({ root: REPO_ROOT, entries: [runTask], workers: [], outDir, layoutDir: OUT_DIR });
  const child = spawnSync(process.execPath, lintArgs, {
    cwd: store, env, encoding: "utf8", timeout: 30_000,
  });
  const output = child.stdout + child.stderr;
  assert.ifError(child.error);
  assert.equal(child.status, 0, output);
  assert.ok(output.includes("rmd lint-plan: 0 task(s) checked"), output);
});

type Ast = { type?: string; value?: unknown; callee?: Ast; arguments?: { expression: Ast }[]; span?: { start: number; end: number } };

function* computedImports(node: unknown): Generator<Ast> {
  if (node === null || typeof node !== "object") return;
  const ast = node as Ast;
  if (ast.type === "CallExpression" && ast.callee?.type === "Import" &&
      ast.arguments?.[0]?.expression.type !== "StringLiteral") yield ast;
  for (const child of Object.values(node)) yield* computedImports(child);
}

// @source-text-subject: the syntax of dynamic imports in the bundle graph is the subject.
// @census-reads: src/ scripts/ packages/ — esbuild selects the source files from these trees.
test("W1-T11155 criterion 2: bundle graphs have no computed relative imports", async () => {
  const esbuild = createRequire(join(REPO_ROOT, "package.json"))("esbuild") as typeof import("esbuild");
  const { metafile } = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    stdin: {
      contents: [...CHILD_ENTRIES.map(entry => entry.source), ...WORKER_ENTRIES]
        .map(path => `import ${JSON.stringify(join(REPO_ROOT, path))};`).join("\n"),
      resolveDir: REPO_ROOT,
    },
    bundle: true, platform: "node", packages: "external", format: "esm", metafile: true, write: false,
  });
  const sites: string[] = [];
  for (const path of Object.keys(metafile.inputs).sort()) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = readFileSync(join(REPO_ROOT, path));
    if (!/\bimport\s*\(/.test(source.toString())) continue;
    const ast = parseSync(source.toString(), { syntax: "typescript", tsx: path.endsWith(".tsx"), decorators: true });
    for (const call of computedImports(ast)) {
      const expression = source.subarray(call.span!.start - 1, call.span!.end - 1).toString();
      sites.push(`${path}: ${expression}`);
    }
  }
  assert.deepEqual(sites.sort(), [
    // Inventory of the remaining runtime targets, with their URL constructors or worker input.
    'scripts/acceptance-author-gate.mjs: import(pathToFileURL(join(REPO_ROOT, "src", "lib", `${name}.ts`)).href)',
    "scripts/census-precheck.mjs: import(url)",
    "scripts/expiring-fixture-census.mjs: import(url)",
    "scripts/lib/author-step-capture.mjs: import(new URL('../../src/lib/test-slot.ts', import.meta.url).href)",
    "src/lib/read-model-worker.ts: import(data.viewsModule)",
    'src/lib/test-gardener.ts: import(pathToFileURL(join(root, "scripts/test-tier-manifest.mjs")).href)',
  ]);
});
