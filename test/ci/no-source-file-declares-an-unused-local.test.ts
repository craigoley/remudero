// @source-text-subject: compiler diagnostics across src/ and declarations of the listed modules.
// @census-reads: src/**/*.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { serverFS } from "typescript/fs";
import { API, type Project } from "typescript/sync";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const sourceFiles = readdirSync(join(REPO_ROOT, "src"), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".ts"))
  .map(entry => join(entry.parentPath, entry.name)).sort();
const listedModules = [
  "src/cli/commands/sweep.ts", "src/lib/commit-message.ts", "src/lib/composition-root.ts",
  "src/lib/config.ts", "src/lib/panel-actions.ts", "src/lib/plan-gardener.ts",
  "src/lib/report-commands.ts", "src/lib/review.ts", "src/lib/risk-judge-eval.ts",
  "src/lib/source-size-followup.ts", "src/lib/tick-read-worker.ts",
];
const unusedCodes = new Set([6133, 6192, 6196, 6198]);

function withSourceProject<T>(sources: ReadonlyMap<string, string>, check: (project: Project) => T): T {
  const configPath = join(REPO_ROOT, ".source-unused-locals.tsconfig.json");
  const files = sourceFiles;
  assert.ok(files.length > 0, "the source corpus must not be empty");
  const config = JSON.stringify({
    extends: join(REPO_ROOT, "tsconfig.json"),
    compilerOptions: { noUnusedLocals: true, noEmit: true },
    files,
    include: [],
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
    assert.deepEqual([...project.parsedCommandLine.fileNames].sort(), [...files].sort());
    assert.equal(project.parsedCommandLine.options.noUnusedLocals, true);
    assert.deepEqual(project.program.getConfigFileParsingDiagnostics(), []);
    assert.deepEqual(project.program.getProgramDiagnostics(), []);
    for (const file of files) {
      assert.ok(project.program.getSourceFile(file), `compiler must load ${file}`);
    }
    assert.deepEqual(project.program.getSyntacticDiagnostics(files), []);
    return check(project);
  } finally {
    api.close();
  }
}

function unusedDeclarations(project: Project) {
  return project.program.getSemanticDiagnostics(sourceFiles)
    .filter(diagnostic => diagnostic.fileName !== undefined
      && sourceFiles.some(file => resolve(REPO_ROOT, file) === resolve(diagnostic.fileName!))
      && unusedCodes.has(diagnostic.code));
}

test("W1-T68 criterion 1: no file under src declares an unused local under noUnusedLocals", () => {
  withSourceProject(new Map(), project => {
    const diagnostics = unusedDeclarations(project);
    assert.equal(diagnostics.length, 0,
      diagnostics.map(diagnostic => `${diagnostic.fileName}:${diagnostic.pos} TS${diagnostic.code}: ${diagnostic.text}`).join("\n"));
  });
});

test("W1-T68 criterion 2: the check reports an unused import planted in a source file", () => {
  const path = join(REPO_ROOT, "src/lib/commit-message.ts");
  const sources = new Map([[path,
    `import { dirname as w1UnusedImportControl } from "node:path";\n${readFileSync(path, "utf8")}`]]);
  withSourceProject(sources, project => {
    const diagnostics = unusedDeclarations(project);
    assert.ok(diagnostics.some(diagnostic => diagnostic.fileName === path
      && diagnostic.code === 6133 && diagnostic.text.includes("w1UnusedImportControl")),
    "the same source-wide check must diagnose the planted import");
  });
});

function declarations(project: Project) {
  const output = project.program.getDeclarationEmit(listedModules.map(file => join(REPO_ROOT, file)));
  assert.equal(output.emitSkipped, false);
  assert.deepEqual(output.diagnostics, []);
  assert.equal(output.outputFiles.size, listedModules.length);
  return output.outputFiles;
}

test("W1-T68 criterion 3: the export surface of each listed module matches origin/main", () => {
  const sources = new Map(listedModules.map(file => [join(REPO_ROOT, file),
    execFileSync("git", ["show", `origin/main:${file}`], { cwd: REPO_ROOT, encoding: "utf8" })]));
  const before = withSourceProject(sources, declarations);
  const after = withSourceProject(new Map(), declarations);
  assert.deepEqual(after, before, "all emitted declarations must preserve names and declared types");
});
