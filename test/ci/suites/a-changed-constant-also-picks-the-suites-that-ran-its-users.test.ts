/**
 * W1-T19135 — a short CI run also takes the suites that ran a function USING a changed constant.
 *
 * Core #24315 added two lines to GUARD_CRITERION_RULES, a list of prompt lines. The inbox suite that prices the prompt
 * runs a function using that list, several calls deep. The list has no body the impact map could credit, and thousands
 * of suites load its file, so no job of the pull request ran that suite, and main turned red after the merge.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { EXECUTED_SUITE_LIMIT, IMPACT_MAP_FORMAT, readExecutedSuites, type ImpactMap } from "#src/lib/test-impact-map.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as script from "#scripts/select-executed-suites.mjs";

const owned: string[] = [];
after(() => { for (const path of owned) rmSync(path, { recursive: true, force: true }); });

const INBOX = "test/a-cash-inbox-draft-that-cannot-finish-spends-nothing.test.ts";
const OTHER = "test/other.test.ts";
const TRIAGE = "test/triage.test.ts";
const many = Array.from({ length: EXECUTED_SUITE_LIMIT + 1 }, (_, i) => `test/many-${i}.test.ts`);
const suites = [INBOX, OTHER, TRIAGE, ...many];
const all = suites.map((_, i) => i);

/** A repo at the map's commit, and one commit later with `edits` made. Every suite loads every file. */
function changed(files: Record<string, string>, functions: Record<string, number[][]>, edits: Record<string, string>) {
  const repo = gitRepo({ kind: "constant-users" });
  const out = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}constant-users-`));
  owned.push(repo.dir, out);
  const commit = (tree: Record<string, string>, message: string) => {
    for (const [path, body] of Object.entries(tree)) {
      mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
      writeFileSync(join(repo.dir, path), body);
    }
    repo.git("add", "-A");
    repo.git("commit", "-qm", message);
    return repo.git("rev-parse", "HEAD").trim();
  };
  const map: ImpactMap = {
    format: IMPACT_MAP_FORMAT, sha: commit({ ...files, ...Object.fromEntries([INBOX, OTHER, TRIAGE].map((s) => [s, "export {};\n"])) }, "mapped"),
    suites, orphanReports: 0,
    files: Object.fromEntries(Object.keys(files).map((path) => [path, { loadedBy: all, functions: functions[path] ?? [] }])),
  };
  commit(edits, "the change");
  const mapPath = join(out, "map.json");
  writeFileSync(mapPath, JSON.stringify(map));
  const paths = Object.keys(edits);
  const job = () => {
    writeFileSync(join(out, "changed.txt"), `${paths.join("\n")}\n`);
    writeFileSync(join(out, "selected.txt"), "");
    const printed: string[] = [];
    const said: string[] = [];
    const status = script.main(["--changed-files", join(out, "changed.txt"), "--selected", join(out, "selected.txt"), "--impact-map", mapPath],
      { root: repo.dir, out: (s: string) => printed.push(s), err: (s: string) => said.push(s) }) as number;
    return { status, printed, said: said.join("\n") };
  };
  return { dir: repo.dir, map: mapPath, paths, job, read: () => readExecutedSuites(repo.dir, mapPath, paths) };
}

// The lines around #24315's change, as main held them, and the two lines it added.
const GRAMMAR = `/** when a criterion is a guard, worded ONCE for every prompt that files a task. */
export const GUARD_CRITERION_RULES: readonly string[] = [
  "and at least one criterion of a task that changes source must not be a guard.",
  "Example of a guard with no \`invariant:\` label: \\"a score from the current hour's puzzle is still sent\\", when main sends it today.",
  "Never join new and kept behaviour in one claim (\\"records the new revision and still copies nine files\\"): write two criteria, the kept one a guard.",
];

export const EXISTING_TEST_SCOPE_RULES: readonly string[] = [
  "a rule of its own",
];
`;
const ADDED = `  "A claim that the new thing stays ABSENT in some case is a guard too, because main shows nothing there already: \\"a word through no marked",
  "island shows no mark\\", \\"a row with no repository adds no link\\". The claim that it appears where it should is the one that proves the work.",
`;
const grammarAfter = GRAMMAR.replace('  "Never join', `${ADDED}  "Never join`);
// The fixtures' own import, in parts: this suite itself imports through the package aliases only.
const GRAMMAR_IMPORT = `import { GUARD_CRITERION_RULES } from "${"."}/proof-grammar.js";`;
const INBOX_SOURCE = `${GRAMMAR_IMPORT}
// GUARD_CRITERION_RULES is only named here.
export function renderDraftPrompt(): string {
  return [
    "Every proof must fail on main.",
    ...GUARD_CRITERION_RULES,
  ].join("\\n");
}
export function unrelated(): number {
  return 1;
}
`;

test("W1-T19135 criterion 1: the change of #24315 picks the inbox suite that ran the prompt using the changed list", () => {
  assert.notEqual(grammarAfter, GRAMMAR);
  const { read, job } = changed(
    { "src/lib/proof-grammar.ts": GRAMMAR, "src/lib/inbox.ts": INBOX_SOURCE },
    // The map also holds a helper of the bundled build, on the first lines: every loader runs it, and it is no function here.
    { "src/lib/inbox.ts": [[1, 11, ...all], [3, 8, 0], [9, 11, 1]] },
    { "src/lib/proof-grammar.ts": grammarAfter },
  );
  assert.deepEqual(read(), { suites: [INBOX] });
  const { status, printed, said } = job();
  assert.equal(status, 0);
  assert.deepEqual(printed, [INBOX]);
  assert.match(said, /EXECUTED-SUITES: \{"added":1\}/);
});

test("W1-T19135 criterion 2: a list used inside another constant picks the suites that ran the users of that one", () => {
  const files = {
    "src/lib/proof-grammar.ts": GRAMMAR,
    "src/lib/architect.ts": GRAMMAR_IMPORT + '\nconst PROMPT = [\n  ...GUARD_CRITERION_RULES,\n].join("\\n");\nexport function plan(): string {\n  return PROMPT;\n}\n',
    // A namesake in a file that imports nothing from the changed one.
    "src/lib/namesake.ts": "const GUARD_CRITERION_RULES = 1;\nexport function own(): number {\n  return GUARD_CRITERION_RULES;\n}\n",
  };
  const functions = { "src/lib/architect.ts": [[5, 7, 2]], "src/lib/namesake.ts": [[2, 4, 1]] };
  assert.deepEqual(changed(files, functions, { "src/lib/proof-grammar.ts": grammarAfter }).read(), { suites: [TRIAGE] });
  assert.deepEqual(changed(files, functions, { "src/lib/proof-grammar.ts": GRAMMAR.replace("a rule of its own", "another rule") }).read(), { suites: [] },
    "only the changed constant counts, not its neighbour");
  assert.deepEqual(changed(files, functions, { "src/lib/proof-grammar.ts": GRAMMAR.replace("worded ONCE", "worded once") }).read(), { suites: [] },
    "a comment changes no constant");
});

test("W1-T19135 criterion 3: a constant whose users more suites ran than the limit is named with their count, and the job goes on", () => {
  const { job } = changed(
    { "src/lib/proof-grammar.ts": GRAMMAR, "src/lib/inbox.ts": INBOX_SOURCE.replace("return 1", "return GUARD_CRITERION_RULES.length") },
    { "src/lib/inbox.ts": [[3, 8, 0], [9, 11, ...all.slice(1)]] },
    { "src/lib/proof-grammar.ts": grammarAfter },
  );
  const { status, printed, said } = job();
  assert.equal(status, 0);
  assert.deepEqual(printed, [INBOX], "the user within the limit still adds its suites");
  assert.ok(said.includes(`"overLimit":[{"constant":"src/lib/proof-grammar.ts#GUARD_CRITERION_RULES","suites":${suites.length - 1}}]`), said);

  // Two users within the limit whose suites together pass it: none is added, and the sum is named.
  const half = Math.ceil(suites.length / 2);
  const both = changed(
    { "src/lib/proof-grammar.ts": GRAMMAR, "src/lib/inbox.ts": INBOX_SOURCE.replace("return 1", "return GUARD_CRITERION_RULES.length") },
    { "src/lib/inbox.ts": [[3, 8, ...all.slice(0, half)], [9, 11, ...all.slice(half)]] },
    { "src/lib/proof-grammar.ts": grammarAfter },
  ).read();
  assert.deepEqual(both, { suites: [], overLimit: [{ constant: "src/lib/proof-grammar.ts#GUARD_CRITERION_RULES", suites: suites.length }] });
});

test("W1-T19135 criterion 4: the suites of a changed function stay picked, also when the users of a constant cannot be read", () => {
  const source = `const LABELS = {\n  one: "a",\n  make: () => {\n    return "b";\n  },\n};\nexport function show(): string {\n  return LABELS.one;\n}\n`;
  const at = (edit: string) => changed({ "src/lib/labels.ts": source }, { "src/lib/labels.ts": [[3, 5, 1], [7, 9, 0]] }, { "src/lib/labels.ts": edit });
  assert.deepEqual(at(source.replace('one: "a"', 'one: "z"')).read(), { suites: [INBOX] }, "a use in the constant's own file");
  assert.deepEqual(at(source.replace('"b"', '"c"')).read(), { suites: [OTHER] }, "a function inside a constant is credited by itself");
  const both = at(source.replace('one: "a"', 'one: "z"').replace("return LABELS.one", "return `${LABELS.one}`"));
  assert.deepEqual(both.read(), { suites: [INBOX] });
  const lost = readExecutedSuites(both.dir, both.map, both.paths, (cmd, args, opts) =>
    args[0] === "grep" ? { status: 128, stdout: "", stderr: "fatal: no such ref" } : spawnSync(cmd, args, opts));
  assert.deepEqual(lost, { suites: [INBOX], problem: "git could not look for the users of 1 constant(s): fatal: no such ref" });
});
