/**
 * W1-T19672: a short run also takes the tests that name the text a change edits.
 *
 * Core #25070 made a refusal quote another reason. 436 suites ran that code, so the night's map added none, and the one
 * suite that still expected the old words turned main red. The map here is a fixture; git, the files and the script are real.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { EXECUTED_SUITE_LIMIT, IMPACT_MAP_FORMAT, NAMED_TEXT_SUITE_LIMIT, readExecutedSuites, type ImpactMap } from "#src/lib/test-impact-map.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as script from "#scripts/select-executed-suites.mjs";

const NAMER = "test/names-it.test.ts";
const STRANGER = "test/names-it-and-never-ran-it.test.ts";
const many = Array.from({ length: EXECUTED_SUITE_LIMIT + 1 }, (_, i) => `test/many-${i}.test.ts`);
const suites = [NAMER, STRANGER, ...many];
/** Every suite but the stranger ran `refuse`; one ran `rare`. */
const ran = suites.map((_, i) => i).filter((i) => i !== 1);
const SOURCE = [
  "export function refuse(kind: string) {",
  '  if (kind === "grep-absent") return "the proof names no file";',
  "  return undefined;",
  "}",
  "export function rare() {", "  return 1;", "}", "",
];

function shortRun(t: FixtureScope, opts: { test: string; edit: (lines: string[]) => void; namers?: number }) {
  const repo = gitRepo({ kind: "named-text", scope: t });
  const put = (path: string, text: string): void => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const commit = (lines: string[], message: string): string => {
    put("src/a.ts", lines.join("\n"));
    repo.git("add", "-A");
    repo.git("commit", "-qm", message);
    return repo.git("rev-parse", "HEAD").trim();
  };
  for (const path of [NAMER, STRANGER, ...many.slice(0, opts.namers ?? 0)]) put(path, opts.test);
  const map: ImpactMap = { format: IMPACT_MAP_FORMAT, sha: commit(SOURCE, "mapped"), suites, orphanReports: 0,
    files: { "src/a.ts": { loadedBy: suites.map((_, i) => i), functions: [[1, 4, ...ran], [5, 7, 2]] } } };
  const after = [...SOURCE];
  opts.edit(after);
  commit(after, "the change");
  const out = ownedFixtureDir(t, "rmd-named-text-").dir;
  const flags = { "changed-files": join(out, "changed.txt"), selected: join(out, "selected.txt"), "impact-map": join(out, "map.json") };
  writeFileSync(flags["changed-files"], "src/a.ts\n");
  writeFileSync(flags.selected, "");
  writeFileSync(flags["impact-map"], JSON.stringify(map));
  const printed: string[] = [];
  const said: string[] = [];
  const status = script.main(Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]),
    { root: repo.dir, out: (s: string) => printed.push(s), err: (s: string) => said.push(s) });
  assert.equal(status, 0);
  const line = JSON.parse(said.join("\n").replace("EXECUTED-SUITES: ", "")) as { added: number; overLimit: unknown[] };
  return { printed, line, repo, map: flags["impact-map"] };
}

const refuse = { function: "src/a.ts#refuse", suites: ran.length };

test("W1-T19672 criterion 1: a suite that ran a changed function past the limit and names its edited text is added", (t) => {
  const edits: Array<[string, string, (lines: string[]) => void]> = [
    ["a joined word", "assert.match(said, /grep-absent/);\n", (l) => { l[1] = '  if (kind === "grep-absent") return explain(kind);'; }],
    ["three words in a row", 'assert.equal(said, "the proof names no file");\n', (l) => { l[1] = l[1]!.replace("the proof names no file", "name a file"); }],
  ];
  for (const [what, text, edit] of edits) {
    const { printed, line } = shortRun(t, { test: text, edit });
    assert.deepEqual(printed, [NAMER], `${what}: the suite that ran it is added, the one that never ran it is not`);
    assert.deepEqual(line, { added: 1, overLimit: [refuse] }, what);
  }
});

test("W1-T19672 criterion 2: text that more suites name than the limit adds none and is named with their count", (t) => {
  const edit = (l: string[]): void => { l[1] = '  if (kind === "grep-absent") return explain(kind);'; };
  const within = shortRun(t, { test: 'run("grep-absent");\n', edit, namers: NAMED_TEXT_SUITE_LIMIT - 1 });
  assert.equal(within.printed.join("\n").split("\n").length, NAMED_TEXT_SUITE_LIMIT, "positive control: at the limit all are added");
  const past = shortRun(t, { test: 'run("grep-absent");\n', edit, namers: NAMED_TEXT_SUITE_LIMIT });
  assert.deepEqual(past.printed, []);
  assert.deepEqual(past.line, { added: 0, overLimit: [refuse, { text: "grep-absent", suites: NAMED_TEXT_SUITE_LIMIT + 1 }] });
});

test("W1-T19672 criterion 3: an edit with no text, a comment, and a function within the limit select as before", (t) => {
  const named = 'run("grep-absent", "the proof names no file");\n';
  const none = shortRun(t, { test: named, edit: (l) => { l[2] = "  return null;"; } });
  assert.deepEqual([none.printed, none.line], [[], { added: 0, overLimit: [refuse] }]);
  const comment = shortRun(t, { test: named, edit: (l) => { l[2] = '  return null; // like "grep-absent"'; } });
  assert.deepEqual([comment.printed, comment.line], [[], { added: 0, overLimit: [refuse] }]);
  const rare = shortRun(t, { test: named, edit: (l) => { l[5] = '  return "grep-absent";'; } });
  assert.deepEqual([rare.printed, rare.line], [[], { added: 0 }], "its one suite no longer exists, and the text rule is not asked");
});

test("text that main changed since the map was taken adds nothing to the next change", (t) => {
  const before = shortRun(t, { test: 'run("grep-absent");\n', edit: (l) => { l[1] = '  if (kind === "grep-absent") return explain(kind);'; } });
  assert.deepEqual(before.printed, [NAMER], "positive control: the change that edits the text takes the suite");
  writeFileSync(join(before.repo.dir, "src/a.ts"), [...SOURCE.slice(0, 1), '  if (kind === "grep-absent") return explain(kind);', "  return null;", ...SOURCE.slice(3)].join("\n"));
  before.repo.git("commit", "-qam", "a later change");
  assert.deepEqual(readExecutedSuites(before.repo.dir, before.map, ["src/a.ts"]).suites, []);
});

test("W1-T19672 criterion 4: a failed look for the text keeps the other suites and names the problem", (t) => {
  const { repo, map } = shortRun(t, { test: "run();\n", edit: (l) => { l[1] = '  if (kind === "grep-absent") return explain(kind);'; l[5] = "  return 2;"; } });
  const lost = readExecutedSuites(repo.dir, map, ["src/a.ts"], (_cmd, args) => args[0] === "grep" || args.includes("HEAD^1")
    ? { status: 128, stdout: "", stderr: "fatal: no such ref" }
    : { status: 0, stdout: repo.git(...args), stderr: "" });
  assert.deepEqual(lost, { suites: [many[0]], overLimit: [refuse], problem: "git could not look for the tests that name 4 pieces of changed text: fatal: no such ref" });
});
