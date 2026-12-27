/**
 * W1-T19401 — the EXECUTED-SUITES line names each changed function that more suites ran than the limit.
 *
 * Core #24631 changed runFixRung, whose edited body 259 suites ran on the night's map. The map knew the suite that then failed on
 * main, added none, and the line said only `"added":3`, so nothing in the job told a reader that code was left out.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { EXECUTED_SUITE_LIMIT, IMPACT_MAP_FORMAT, readExecutedSuites, type ImpactMap } from "#src/lib/test-impact-map.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as script from "#scripts/select-executed-suites.mjs";

const RARE = "test/rare.test.ts";
const suites = [RARE, ...Array.from({ length: EXECUTED_SUITE_LIMIT + 1 }, (_, i) => `test/many-${i}.test.ts`)];
const all = suites.map((_, i) => i);
const SOURCE = [
  "export async function busy(n: number) {", "  return n;", "}",
  "export function rare() {", "  return 1;", "}",
  "export const arrow = async (n: number) => {", "  return n;", "};",
  "register(", "  (n: number) => {", "    return n;", "  });", "",
];
/** The bundler's helper row starts at line 1 and every loader ran it. */
const functions = [[1, 14, ...all], [1, 3, ...all.slice(1)], [4, 6, 0], [7, 9, ...all.slice(1)], [11, 13, ...all.slice(1)]];

function changed(t: FixtureScope, edit: (lines: string[]) => void) {
  const repo = gitRepo({ kind: "skipped-functions", scope: t });
  const commit = (lines: string[], message: string) => {
    mkdirSync(join(repo.dir, "src"), { recursive: true });
    mkdirSync(join(repo.dir, "test"), { recursive: true });
    writeFileSync(join(repo.dir, "src/a.ts"), lines.join("\n"));
    writeFileSync(join(repo.dir, RARE), "export {};\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", message);
    return repo.git("rev-parse", "HEAD").trim();
  };
  const map: ImpactMap = { format: IMPACT_MAP_FORMAT, sha: commit(SOURCE, "mapped"), suites, orphanReports: 0,
    files: { "src/a.ts": { loadedBy: all, functions } } };
  const after = [...SOURCE];
  edit(after);
  commit(after, "the change");
  const out = ownedFixtureDir(t, "rmd-skipped-functions-").dir;
  const flags = { "changed-files": join(out, "changed.txt"), selected: join(out, "selected.txt"), "impact-map": join(out, "map.json") };
  writeFileSync(flags["changed-files"], "src/a.ts\n");
  writeFileSync(flags.selected, "");
  writeFileSync(flags["impact-map"], JSON.stringify(map));
  const printed: string[] = [];
  const said: string[] = [];
  const status = script.main(Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]),
    { root: repo.dir, out: (s: string) => printed.push(s), err: (s: string) => said.push(s) });
  return { status, printed, said: said.join("\n"), read: readExecutedSuites(repo.dir, flags["impact-map"], ["src/a.ts"]) };
}

test("W1-T19401 criterion 1: the EXECUTED-SUITES line names a changed function that more suites ran than the limit, with their count", (t) => {
  const { status, printed, said } = changed(t, (l) => { l[1] = "  return n + 1;"; });
  assert.equal(status, 0);
  assert.deepEqual(printed, []);
  assert.equal(said, `EXECUTED-SUITES: {"added":0,"overLimit":[{"function":"src/a.ts#busy","suites":${EXECUTED_SUITE_LIMIT + 1}}]}`);
});

test("W1-T19401 criterion 2: a function within the limit still adds its suites and is not named", (t) => {
  const alone = changed(t, (l) => { l[4] = "  return 2;"; });
  assert.deepEqual(alone.printed, [RARE]);
  assert.equal(alone.said, 'EXECUTED-SUITES: {"added":1}');
  // Changed beside one past the limit, it still adds its suite and only the other is named.
  const beside = changed(t, (l) => { l[1] = "  return n + 1;"; l[4] = "  return 2;"; });
  assert.deepEqual(beside.printed, [RARE]);
  assert.equal(beside.said, `EXECUTED-SUITES: {"added":1,"overLimit":[{"function":"src/a.ts#busy","suites":${EXECUTED_SUITE_LIMIT + 1}}]}`);
});

test("W1-T19401 criterion 3: an arrow function is named by its constant, and an unnamed one by its line", (t) => {
  const { read } = changed(t, (l) => { l[4] = "  return 2;"; l[7] = "  return n + 1;"; l[11] = "    return n + 1;"; });
  assert.deepEqual(read.suites, [RARE]);
  assert.deepEqual(read.overLimit?.map((o) => "function" in o && o.function), ["src/a.ts#arrow", "src/a.ts:11"]);
});
