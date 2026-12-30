// @source-text-subject: source-wide unused-local diagnostics and exported compiler types.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { serverFS } from "typescript/fs";
import { API, type Project } from "typescript/sync";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const sourceRoot = join(REPO_ROOT, "src") + "/";
const unusedCodes = new Set([6133, 6192, 6196, 6198]);

function withSourceProject<T>(sources: ReadonlyMap<string, string>, check: (project: Project) => T): T {
  const configPath = join(REPO_ROOT, ".source-unused-locals.tsconfig.json");
  const config = JSON.stringify({
    extends: join(REPO_ROOT, "tsconfig.json"),
    compilerOptions: { noUnusedLocals: true, noEmit: true },
    include: [join(REPO_ROOT, "src/**/*.ts")],
  });
  const api = new API({
    cwd: REPO_ROOT,
    fs: {
      directoryExists: serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.noop,
      removeFile: serverFS.noop,
      fileExists: file => file === configPath ? true : serverFS.useOS,
      readFile: file => file === configPath ? config : sources.get(file) ?? serverFS.useOS,
    },
  });
  try {
    using snapshot = api.createSnapshot({ openProjects: [configPath] });
    const project = snapshot.getConfiguredProject(configPath);
    assert.ok(project, "the compiler must load the source project");
    const files = project.parsedCommandLine.fileNames;
    assert.ok(files.length > 0, "the source corpus must be nonempty");
    assert.ok(files.every(file => file.startsWith(sourceRoot)));
    assert.equal(project.parsedCommandLine.options.noUnusedLocals, true);
    assert.deepEqual(project.program.getConfigFileParsingDiagnostics(), []);
    assert.deepEqual(project.program.getProgramDiagnostics(), []);
    assert.deepEqual(project.program.getSyntacticDiagnostics(files), []);
    return check(project);
  } finally {
    api.close();
  }
}

function unusedDeclarations(project: Project) {
  return project.program.getSemanticDiagnostics(project.parsedCommandLine.fileNames)
    .filter(diagnostic => diagnostic.fileName !== undefined
      && resolve(diagnostic.fileName).startsWith(sourceRoot)
      && unusedCodes.has(diagnostic.code));
}

const listedModules = [
  "src/cli/commands/sweep.ts", "src/lib/commit-message.ts", "src/lib/composition-root.ts",
  "src/lib/config.ts", "src/lib/model-canary-retention-schedule.ts", "src/lib/model-canary-runner.ts",
  "src/lib/panel-actions.ts", "src/lib/plan-gardener.ts", "src/lib/report-commands.ts",
  "src/lib/review.ts", "src/lib/risk-judge-eval.ts", "src/lib/source-size-followup.ts", "src/lib/tick-read-worker.ts",
];

function exportSurface(project: Project, files: readonly string[]) {
  const emitted = project.program.getDeclarationEmit(files.map(file => join(REPO_ROOT, file)));
  assert.equal(emitted.emitSkipped, false);
  assert.deepEqual(emitted.diagnostics, []);
  assert.equal(emitted.outputFiles.size, files.length, "every listed module must emit a declaration");
  return [...emitted.outputFiles].map(([file, output]) => ({ file, text: output.text }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

test("W1-T68 criterion 1: no file under src declares an unused local under noUnusedLocals", () => {
  withSourceProject(new Map(), project => {
    const diagnostics = unusedDeclarations(project);
    assert.equal(diagnostics.length, 0,
      diagnostics.map(diagnostic => `${diagnostic.fileName}:${diagnostic.pos} TS${diagnostic.code}: ${diagnostic.text}`).join("\n"));
  });
});

test("W1-T68 criterion 2: the check reports an unused import planted in a source file", () => {
  const file = join(REPO_ROOT, "src/lib/config.ts");
  const sources = new Map([[file,
    `import { dirname as w1UnusedImportControl } from "node:path";\n${readFileSync(file, "utf8")}`]]);
  withSourceProject(sources, project => {
    assert.ok(unusedDeclarations(project).some(diagnostic => diagnostic.fileName === file
      && diagnostic.code === 6133 && diagnostic.text.includes("w1UnusedImportControl")),
    "the source-wide check must report the planted unused import");
  });
});

test("W1-T68 criterion 3: the export surface of each listed module matches origin/main", t => {
  const testPath = "test/ci/no-source-file-declares-an-unused-local.test.ts";
  const base = execFileSync("git", ["rev-parse", "origin/main"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  // This cleanup's preservation guard retires after landing; future API changes remain possible.
  const landed = execFileSync("git", ["ls-tree", "--name-only", base, "--", testPath],
    { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  if (landed === testPath) {
    t.skip("the export preservation guard applies to the PR adding this check");
    return;
  }
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", base, "--", ...listedModules],
    { cwd: REPO_ROOT, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  assert.ok(files.length > 0);
  for (const file of listedModules) {
    assert.equal(existsSync(join(REPO_ROOT, file)), files.includes(file), `${file}: module presence must match origin/main`);
  }
  const sources = new Map(files.map(file => [join(REPO_ROOT, file),
    execFileSync("git", ["show", `${base}:${file}`], { cwd: REPO_ROOT, encoding: "utf8" })]));
  const before = withSourceProject(sources, project => exportSurface(project, files));
  const after = withSourceProject(new Map(), project => exportSurface(project, files));
  assert.deepEqual(after, before, "export names and declared types must match origin/main");
});
