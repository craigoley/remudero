/**
 * The daemon's main loop turns while an awaited selection parses the code tree. Measured on the host on 2026-12-27: the
 * parse held that loop for 44.3 s in 29 stalls, the longest 3.6 s, because only the read before it was awaited.
 * Each test proves a turn by work that can only run on one (an immediate), never by milliseconds.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  affectedGraphFileParses, affectedSelectionOrFull, affectedSelectionOrFullAsync, buildAffectedSuitesGraph,
  buildAffectedSuitesGraphInTurns, selectAffectedSuites, selectAffectedSuitesInTurns, type AffectedSuitesInput,
} from "#src/lib/affected-suites.js";
import { coverageNarrowSuites } from "#src/lib/coverage-narrow.js";
import { importClosureAt } from "#src/lib/import-closure.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ALIASES = { "#src/*": "./src/*" };
/** The parent folder in a fixture's own import, kept out of this file's specifiers. */
const UP = "..";
const PAIRS = 6;
/** Longer than one turn's share of characters, so a turn passes after each file. */
const filler = (tag: string): string => `const ${tag} = "${"x".repeat(300_000)}";\nvoid ${tag};\n`;

/** PAIRS source files, each with one suite that imports it. `tag` keeps the texts new to the parse cache. */
function tree(tag: string): Map<string, string> {
  return new Map(Array.from({ length: PAIRS }, (_, i) => [
    [`src/lib/${tag}-${i}.ts`, `export const v${i} = ${i};\n${filler(`${tag}Source${i}`)}`],
    [`test/${tag}-${i}.test.ts`, `import { v${i} } from "${UP}/src/lib/${tag}-${i}.js";\nvoid v${i};\n${filler(`${tag}Suite${i}`)}`],
  ] as Array<[string, string]>).flat());
}
const inputOf = (files: ReadonlyMap<string, string>): AffectedSuitesInput => ({ files: files as Map<string, string>, pathReaders: [] });

/** Runs `work` and returns, for each loop turn before it ended, how many files had been parsed since it began. */
async function parsesSeenByTurns<T>(work: () => Promise<T>): Promise<{ value: T; seen: number[]; parsed: number }> {
  const before = affectedGraphFileParses();
  const seen: number[] = [];
  let ended = false;
  const look = (): void => {
    if (ended) return;
    seen.push(affectedGraphFileParses() - before);
    setImmediate(look);
  };
  setImmediate(look);
  try {
    return { value: await work(), seen, parsed: affectedGraphFileParses() - before };
  } finally {
    ended = true;
  }
}
/** Whether the loop turned while some of `parsed` files were read and others were not. */
const turnedMidParse = ({ seen, parsed }: { seen: number[]; parsed: number }): boolean => seen.some((n) => n > 0 && n < parsed);

test("an awaited selection lets the loop turn while it parses the tree", async () => {
  const run = await parsesSeenByTurns(() => affectedSelectionOrFullAsync(["src/lib/turns-2.ts"], async () => inputOf(tree("turns"))));
  assert.equal(run.parsed, 2 * PAIRS, "control: every file was parsed, none was already cached");
  assert.ok(turnedMidParse(run), `the loop turned between two parses, saw ${run.seen.join(",")} of ${run.parsed}`);
  assert.deepEqual(run.value.suites, ["test/turns-2.test.ts"]);
});

test("an awaited selection and an awaited graph equal the synchronous ones", async () => {
  const changed = ["src/lib/equal-1.ts", "test/equal-4.test.ts"];
  const files = tree("equal");
  const awaited = await affectedSelectionOrFullAsync(changed, async () => inputOf(files));
  assert.deepEqual(awaited, affectedSelectionOrFull(changed, () => inputOf(files)));
  assert.deepEqual(await selectAffectedSuitesInTurns(changed, inputOf(files)), selectAffectedSuites(changed, inputOf(files)));
  assert.deepEqual(awaited.suites, ["test/equal-1.test.ts", "test/equal-4.test.ts"], "control: the selection names suites");
  assert.deepEqual(await buildAffectedSuitesGraphInTurns(files, changed, ALIASES), buildAffectedSuitesGraph(files, changed, ALIASES));
  const forced = await affectedSelectionOrFullAsync(["package-lock.json"], async () => inputOf(files));
  assert.deepEqual(forced, affectedSelectionOrFull(["package-lock.json"], () => inputOf(files)), "a forced full run says the same");
});

test("a parse that throws part way gives an awaited selection the same named full run", async () => {
  const files = tree("throws");
  // The alias map is read at the first `#` specifier, here in the last file, and this root has no package.json to read.
  files.set("test/throws-alias.test.ts", 'import { v0 } from "#src/lib/throws-0.js";\nvoid v0;\n');
  const input = { ...inputOf(files), packageRoot: "/nonexistent-root-of-the-turns-test" };
  const run = await parsesSeenByTurns(() => affectedSelectionOrFullAsync(["src/lib/throws-0.ts"], async () => input));
  assert.ok(turnedMidParse(run), "control: the loop had turned before the parse threw");
  assert.equal(run.value.fullRun, true);
  assert.match(run.value.reasons[0]!, /^full run: the selector could not read its input — cannot read the package imports map from /);
  assert.deepEqual(run.value, affectedSelectionOrFull(["src/lib/throws-0.ts"], () => input));
});

test("a build that runs inside an awaited one costs neither of them a second parse", async () => {
  const mine = tree("mine");
  const other = new Map([["src/lib/turns-other.ts", "export const other = 1;\n"]]);
  /** Builds `mine` in turns with a whole build of `other` in each of them; returns the parses of `mine` alone. */
  const interrupted = async (): Promise<number> => {
    const before = affectedGraphFileParses();
    let ended = false;
    let builds = 0;
    let otherParses = 0;
    const interrupt = (): void => {
      if (ended) return;
      const at = affectedGraphFileParses();
      buildAffectedSuitesGraph(other, [], ALIASES);
      otherParses += affectedGraphFileParses() - at;
      builds += 1;
      setImmediate(interrupt);
    };
    setImmediate(interrupt);
    const graph = await buildAffectedSuitesGraphInTurns(mine, [], ALIASES);
    ended = true;
    assert.ok(builds > 1, "control: other builds began and ended while this one was between turns");
    const parses = affectedGraphFileParses() - before - otherParses;
    assert.deepEqual(graph, buildAffectedSuitesGraph(mine, [], ALIASES));
    assert.equal(affectedGraphFileParses() - before - otherParses, parses, "the awaited build kept all it used for the next");
    return parses;
  };
  assert.equal(await interrupted(), mine.size, "a cold awaited build parses each text once");
  assert.equal(await interrupted(), 0, "a warm one still has what the last build left when it began");

  buildAffectedSuitesGraph(other, [], ALIASES);
  const forgotten = affectedGraphFileParses();
  buildAffectedSuitesGraph(mine, [], ALIASES);
  assert.equal(affectedGraphFileParses() - forgotten, mine.size, "a finished awaited build holds nothing that a later build did not use");
});

test("two awaited builds of one tree share their parses", async () => {
  const files = tree("shared");
  const before = affectedGraphFileParses();
  const [one, two] = await Promise.all([1, 2].map(() => buildAffectedSuitesGraphInTurns(new Map(files), [], ALIASES)));
  assert.deepEqual(one, two);
  assert.equal(affectedGraphFileParses() - before, files.size);
});

test("the narrow coverage listing and the import closure let the loop turn while they parse", async (t) => {
  const repo = gitRepo({ kind: "graph-turns" });
  t.after(() => repo.cleanup());
  const files = tree("listing");
  for (const [path, text] of [...files, ["package.json", "{}\n"] as const]) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", ".");
  const narrow = await parsesSeenByTurns(() => coverageNarrowSuites(repo.dir, ["src/lib/listing-3.ts"]));
  assert.deepEqual([...narrow.value], ["test/listing-3.test.ts"]);
  assert.ok(turnedMidParse(narrow), "the narrow listing yields");

  const paths = [...files.keys()];
  const edges = paths.filter((path) => path.startsWith("test/")).flatMap((path, i) =>
    [`rev:${path}:import { v${i} } from "${UP}/src/lib/listing-${i}.js";`, `rev:${path}:${"y".repeat(300_000)} from "nowhere"`]);
  const git = async (args: string[]): Promise<string> => (args[0] === "ls-tree" ? paths : edges).join("\n");
  const closure = await parsesSeenByTurns(() => importClosureAt("/listing", git, ["rev"], ["test/listing-3.test.ts"]));
  assert.deepEqual([...closure.value.get("test/listing-3.test.ts")!], ["test/listing-3.test.ts", "src/lib/listing-3.ts"]);
  assert.ok(turnedMidParse(closure), "the import closure yields");
});
