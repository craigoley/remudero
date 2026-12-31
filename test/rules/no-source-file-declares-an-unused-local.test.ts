// @source-text-subject: compiler diagnostics across every file under src/.
// @census-reads: src/**/*.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { serverFS } from "typescript/fs";
import { API } from "typescript/sync";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const UNUSED_CODES = new Set([6133, 6192, 6196, 6198]);
const PLANTED_IN = join(REPO_ROOT, "src/lib/commit-message.ts");
const PLANTED_NAME = "w1T68UnusedImportControl";

/** One compile of src/ with an unused import planted in one file; every unused local it finds, as text. */
function unusedLocalsWithOnePlanted(): string[] {
  const files = readdirSync(join(REPO_ROOT, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
  const configPath = join(REPO_ROOT, ".source-unused-locals.tsconfig.json");
  const config = JSON.stringify({
    extends: join(REPO_ROOT, "tsconfig.json"),
    compilerOptions: { noUnusedLocals: true, noEmit: true },
    files,
    include: [],
  });
  // The import goes last, so the positions of the file's own findings stay true.
  const planted = `${readFileSync(PLANTED_IN, "utf8")}\nimport { dirname as ${PLANTED_NAME} } from "node:path";\n`;
  const api = new API({
    cwd: REPO_ROOT,
    fs: {
      directoryExists: serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.noop,
      removeFile: serverFS.noop,
      fileExists: (file) => file === configPath ? true : serverFS.useOS,
      readFile: (file) => file === configPath ? config : file === PLANTED_IN ? planted : serverFS.useOS,
    },
  });
  try {
    using snapshot = api.createSnapshot({ openProjects: [configPath] });
    const project = snapshot.getConfiguredProject(configPath);
    assert.ok(project, "the compiler must load the source project");
    assert.equal(project.parsedCommandLine.options.noUnusedLocals, true);
    assert.deepEqual(project.program.getConfigFileParsingDiagnostics(), []);
    assert.deepEqual(project.program.getProgramDiagnostics(), []);
    for (const file of files) assert.ok(project.program.getSourceFile(file), `the compiler must load ${file}`);
    assert.deepEqual(project.program.getSyntacticDiagnostics(files), []);
    const sources = new Set(files.map((file) => resolve(file)));
    return project.program.getSemanticDiagnostics(files)
      .filter((d) => d.fileName !== undefined && sources.has(resolve(d.fileName)) && UNUSED_CODES.has(d.code))
      .map((d) => `${d.fileName}:${d.pos} TS${d.code}: ${d.text}`);
  } finally {
    api.close();
  }
}

let found: string[] | undefined;
const findings = (): string[] => found ??= unusedLocalsWithOnePlanted();

test("W1-T68 criterion 1: no file under src declares an unused local under noUnusedLocals", () => {
  assert.deepEqual(findings().filter((finding) => !finding.includes(PLANTED_NAME)), []);
});

test("W1-T68 criterion 2: the check reports an unused import planted in a source file", () => {
  assert.equal(findings().filter((finding) => finding.includes(PLANTED_NAME) && finding.startsWith(PLANTED_IN)).length, 1);
});
