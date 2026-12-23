// @source-text-subject: compiler diagnostics and exported declarations of the two entry files.
// @census-reads: src/run-task.ts src/cli/commands/run-task-verb.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { serverFS } from "typescript/fs";
import { API, type Project } from "typescript/sync";
import { compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const entryFiles = ["src/run-task.ts", "src/cli/commands/run-task-verb.ts"];
const unusedCodes = new Set([6133, 6192, 6196, 6198]);

function withEntryProject<T>(sources: ReadonlyMap<string, string>, check: (project: Project) => T): T {
  const configPath = join(REPO_ROOT, ".entry-unused-locals.tsconfig.json");
  const files = entryFiles.map(file => join(REPO_ROOT, file));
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
    assert.ok(project, "the compiler must load the entry project");
    assert.deepEqual([...project.parsedCommandLine.fileNames].sort(), [...files].sort());
    assert.equal(project.parsedCommandLine.options.noUnusedLocals, true);
    assert.deepEqual(project.program.getConfigFileParsingDiagnostics(), []);
    assert.deepEqual(project.program.getProgramDiagnostics(), []);
    for (const file of files) {
      assert.ok(project.program.getSourceFile(file), `compiler must load ${file}`);
      assert.deepEqual(project.program.getSyntacticDiagnostics(file), []);
    }
    return check(project);
  } finally {
    api.close();
  }
}

function unusedDeclarations(project: Project) {
  return entryFiles.flatMap(file => project.program.getSemanticDiagnostics(join(REPO_ROOT, file)))
    .filter(diagnostic => diagnostic.fileName !== undefined
      && entryFiles.some(file => resolve(REPO_ROOT, file) === resolve(diagnostic.fileName!))
      && unusedCodes.has(diagnostic.code));
}

function exportNames(project: Project): string[][] {
  return entryFiles.map(file => {
    const source = project.program.getSourceFile(join(REPO_ROOT, file));
    assert.ok(source);
    const symbol = project.checker.getSymbolAtLocation(source);
    assert.ok(symbol, `${file} must be a module`);
    const names = project.checker.getExportsOfModule(symbol).map(exported => exported.name).sort();
    assert.ok(names.length > 0, `${file} must expose a nonempty export surface`);
    return names;
  });
}

test("W1-T17162 the two entry files declare no unused local", () => {
  withEntryProject(new Map(), project => {
    const diagnostics = unusedDeclarations(project);
    assert.equal(diagnostics.length, 0,
      diagnostics.slice(0, 10).map(diagnostic => `${diagnostic.fileName}:${diagnostic.pos} TS${diagnostic.code}: ${diagnostic.text}`).join("\n"));
  });
});

test("the entry compiler ratchet detects an unused import in each file", () => {
  const sources = new Map(entryFiles.map(file => {
    const path = join(REPO_ROOT, file);
    return [path, `import { dirname as w1UnusedImportControl } from "node:path";\n${readFileSync(path, "utf8")}`];
  }));
  withEntryProject(sources, project => {
    const diagnostics = unusedDeclarations(project);
    for (const file of entryFiles) {
      assert.ok(diagnostics.some(diagnostic => diagnostic.fileName === join(REPO_ROOT, file)
        && diagnostic.text.includes("w1UnusedImportControl")), `the control must be diagnosed in ${file}`);
    }
  });
});

test("W1-T17162 the export names of both entry files are unchanged", t => {
  const sources = new Map<string, string>();
  for (const file of entryFiles) {
    const before = compressionPinBase(file, import.meta.url);
    if (before === undefined) {
      t.skip("the export comparison applies to the PR adding this cleanup test");
      return;
    }
    sources.set(join(REPO_ROOT, file), before);
  }
  const before = withEntryProject(sources, exportNames);
  const after = withEntryProject(new Map(), exportNames);
  assert.deepEqual(after, before, "type and value export names must survive the cleanup");
});
