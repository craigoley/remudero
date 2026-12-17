// @census-reads: none — read calls and source-subject markers below belong to temporary fixture readers.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readRenameDodgeRound, renameDodgeRefusal } from "#src/lib/fix-round-rename-dodge.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const SOURCE = "src/lib/a.ts";
const READER = "test/reader.test.ts";
const SUBJECT_MARKER = ["@source", "text-subject"].join("-");
const local = (name: string) => `export function drain() { const ${name} = "value"; return ${name}; }\n`;
// Build fixture module syntax from values so it cannot become this suite's own import edge.
const moduleLine = (prefix: string, specifier: string, suffix = ";") => `${prefix}${JSON.stringify(specifier)}${suffix}`;

async function round(t: TestContext, reader: string, before = local("a"), after = local("part"), path = SOURCE) {
  const repo = gitRepo({ scope: t, kind: "rename-import-reader" });
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  };
  put(path, before);
  put(READER, reader);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed source and unchanged reader");
  const base = repo.git("rev-parse", "HEAD");
  put(path, after);
  const input = await readRenameDodgeRound(repo.dir, base);
  assert.ok(input, "the production round reader finds the rename");
  assert.deepEqual([...input.changedPaths], [], "the reader is unchanged");
  assert.deepEqual(await input.listReaders(input.pairs[0]!.old), [READER], "positive control: git finds the reader");
  return { input, repo, base, refusal: await renameDodgeRefusal(input) };
}

test("W1-T16749 criterion 1: import-only readers allow a local rename, including core PR 22093's source to part shape", async (t) => {
  const specifier = "#src/lib/a.js";
  const modules = {
    named: moduleLine("import { drain } from ", specifier),
    assertionDivision: `const ratio = count! / 2;\n${moduleLine("import { drain } from ", specifier)}`,
    default: moduleLine("import drain from ", specifier),
    sideEffect: moduleLine("import ", specifier),
    relative: moduleLine("import { drain } from ", "./a.js"),
    extensionless: moduleLine("import { drain } from ", "../lib/a"),
    multiline: moduleLine("import {\n  drain,\n} from /* module path */ ", specifier),
    reexport: moduleLine("export { drain } from ", specifier),
    exportAll: moduleLine("export * from ", specifier),
    typeImport: moduleLine("import type { Drain } from ", specifier),
    typeExport: moduleLine("export type { Drain } from ", specifier),
    dynamic: moduleLine("await import(/* module path */ ", specifier, ");"),
    dynamicOptions: moduleLine("await import(", specifier, ', { with: { type: "json" } });'),
    dynamicTemplate: `await import(\`${specifier}\`);`,
    dynamicParentheses: moduleLine("await import(((", specifier, ")));"),
    dynamicTemplateHead: `await import(\`${specifier}?v=\${revision}\`);`,
    dynamicTemplateTail: `await import(\`\${root}/${specifier}\`);`,
  };
  for (const [shape, module] of Object.entries(modules)) {
    await t.test(shape, async (sub) => {
      const reader = `${module}\ntest("a stays in the title", () => check("a fixture"));\n`;
      const { input, refusal } = await round(sub, reader);
      assert.deepEqual(input.pairs, [{ old: "a", next: "part", localTo: [SOURCE] }]);
      assert.equal(refusal, undefined);
    });
  }
  await t.test("a path in a comment is not a source read", async (sub) => {
    const reader = `${modules.named}\n// source lives at ${SOURCE}\nconst fixture = "a";\n`;
    assert.equal((await round(sub, reader)).refusal, undefined);
  });
  await t.test("core PR 22093 replay in both worktree and committed modes", async (sub) => {
    const path = "src/lib/source-text-readers.ts";
    const before = "export function literals(text: string) {\n  const source = text.trim();\n  return source;\n}\n";
    const after = before.replace(/\bsource\b/g, "part");
    const reader = moduleLine("import { literals } from ", "#src/lib/source-text-readers.js") +
      '\ntest("source readers", () => check("source fixture"));\n';
    const { input, refusal, repo, base } = await round(sub, reader, before, after, path);
    assert.deepEqual(input.pairs, [{ old: "source", next: "part", localTo: [path] }]);
    assert.equal(refusal, undefined);
    repo.git("commit", "-qam", "rename the local source");
    const committed = await readRenameDodgeRound(repo.dir, base, "HEAD");
    assert.ok(committed);
    assert.equal(await renameDodgeRefusal(committed), undefined);
  });
});

test("W1-T16749 criterion 2: a text path or covering source-subject marker still refuses and names the reader line", async (t) => {
  const module = moduleLine("import { drain } from ", "#src/lib/a.js");
  const readers = {
    readFileSync: `${module}\nconst text = readFileSync("${SOURCE}", "utf8");\nconst pattern = /session/;\n`,
    url: `${module}\nconst url = new URL("./a.ts", import.meta.url);\nconst pattern = "session";\n`,
    joinedStem: `${module}\nconst file = ["src/lib", "a.ts"].join("/");\nconst pattern = /session/;\n`,
    barePath: `${module}\nconst file = "src/lib/a";\nconst pattern = /session/;\n`,
    objectImport: `${module}\nconst file = loader.import("${SOURCE}");\nconst pattern = /session/;\n`,
    exportedPath: `${module}\nexport const file = "${SOURCE}";\nconst pattern = /session/;\n`,
    importOptionsPath: moduleLine("await import(", "#src/lib/other.js", `, { with: { file: "${SOURCE}" } });`) +
      '\nconst text = "fixture";\nconst pattern = /session/;\n',
    regexPath: `${module}\nconst file = /lib\\/a\\.ts/;\nconst pattern = /session/;\n`,
    markerFile: `${module}\n// ${SUBJECT_MARKER}: ${SOURCE}\nconst pattern = /session/;\n`,
    markerDirectory: `${module}\n// ${SUBJECT_MARKER}: src/lib/\nconst pattern = "session";\n`,
    markerGlob: `${module}\n// ${SUBJECT_MARKER}: src/lib/*.ts — source text is the subject\nconst pattern = /session/;\n`,
  };
  for (const [shape, reader] of Object.entries(readers)) {
    await t.test(shape, async (sub) => {
      const { input, refusal } = await round(sub, reader, local("session"), local("runId"));
      assert.deepEqual(input.pairs, [{ old: "session", next: "runId", localTo: [SOURCE] }]);
      assert.equal(refusal, `census-rename-dodge: session → runId leaves an unchanged reader at ${READER}:3`);
    });
  }
  await t.test("a marker covering another file grants no reach", async (sub) => {
    const reader = `${module}\n// ${SUBJECT_MARKER}: src/lib/other.ts\nconst pattern = /session/;\n`;
    assert.equal((await round(sub, reader, local("session"), local("runId"))).refusal, undefined);
  });
});

test("W1-T16749 criterion 3: top-level, exported and unreadable bindings retain the original refusal", async (t) => {
  const reader = moduleLine("import { drain } from ", "#src/lib/a.js") + '\nconst pattern = /session/;\n';
  const sources = {
    topLevel: "const session = 1;\nexport function drain() { return session; }\n",
    exported: "export const session = 1;\n",
    unreadable: "export function drain(session) { return session; }\nfunction open( {\n",
  };
  for (const [shape, before] of Object.entries(sources)) {
    await t.test(shape, async (sub) => {
      const { input, refusal } = await round(sub, reader, before, before.replace(/\bsession\b/g, "runId"));
      assert.deepEqual(input.pairs, [{ old: "session", next: "runId" }]);
      assert.equal(refusal, `census-rename-dodge: session → runId leaves an unchanged reader at ${READER}:2`);
    });
  }
});
