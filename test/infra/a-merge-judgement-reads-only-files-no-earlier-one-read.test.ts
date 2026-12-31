/**
 * W1-T19059: two gates of the merge-time judge read some 8,000 files, of which a merge changes a handful, and every
 * judgement found each file's imports and copied fixtures again: 9 of its 13 CPU seconds. What a judgement finds now goes
 * to the next one by the text's hash, for the same program only. Each test drives the thread from its production bundle
 * and compares it with a count made in place.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { judgeMergedRatchets, mergedRatchetReaders, type MergedRatchetInputs, type MergedRatchetJudgement } from "#src/lib/merged-ratchet-verdict.js";
import { judgeMergedRatchetsInWorker, mergedRatchetFactsKept } from "#src/lib/merged-ratchet-worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Files = Record<string, string>;
/** One import line, built from its specifier so this file carries no specifier of its own. */
const use = (spec: string): string => `import ${JSON.stringify(spec)};\n`;
const RUN_TASK = ["src", "run-task"].join("/");
const usesRunTask = use(`../${RUN_TASK}.js`);
const copy = (name: string): string => `function ${name}(dir: string) { return dir; }\n`;
const BASELINES: Files = {
  "package.json": "{}",
  "scripts/affected-reach-baseline.json": JSON.stringify({ importerCount: 1, largestScc: 9, medianReachPercent: 100 }),
  "scripts/fixture-copy-baseline.json": JSON.stringify({ repoBuilderFunctionNames: 1 }),
};
const MAIN: Files = {
  ...BASELINES, [`${RUN_TASK}.ts`]: "export const r = 1;\n", "src/a.ts": "export const a = 1;\n", "test/old.test.ts": usesRunTask + copy("seedRepo"),
};

const WORKER = "src/lib/merged-ratchet-worker.ts";
let dir = "";
let bundle = "";
before(async () => {
  // @ts-expect-error a plain .mjs script with no declaration file.
  const { buildChildEntries } = await import("#scripts/build-child-entries.mjs");
  dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}judge-facts-`));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  const { workers } = await buildChildEntries({ root: REPO_ROOT, entries: [], workers: [WORKER], outDir: dir });
  bundle = join(dir, workers[0].bundle);
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** The plain inputs of a merge that lands `landed` on `MAIN`, as the read hands them to the thread. */
function merge(landed: Files): Extract<MergedRatchetInputs, { changed: string[] }> {
  const landing = Object.keys(landed);
  const files = [...new Set([...Object.keys(MAIN), ...landing])];
  const read = [...new Set([...files, "CLAUDE.md", "scripts/clock-signature-baseline.json", "scripts/source-size-baseline.json",
    "scripts/deps-interface-baseline.json", "scripts/claude-md-budget-baseline.json", "scripts/learnings-budget-baseline.json"])];
  const blobs = {
    merged: new Map(read.map((path) => [path, landed[path] ?? MAIN[path] ?? null])),
    main: new Map(read.map((path) => [path, MAIN[path] ?? null])),
    printed: [],
  };
  const code = files.filter((path) => path.endsWith(".ts"));
  return { mainSha: "m", headSha: "h", changed: landing, landing, measuredFiles: [], populationFiles: code, reachFiles: code, blobs, ...mergedRatchetReaders(blobs) };
}

/** The thread's judgement, checked against one made in place, and how many files it had to read (0: none anew). */
async function judge(landed: Files): Promise<{ judgement: MergedRatchetJudgement; found: number }> {
  const answer = await judgeIn(pathToFileURL(bundle), landed);
  assert.deepEqual(answer.judgement, judgeMergedRatchets(merge(landed)), "the judgement made in place");
  return answer;
}
async function judgeIn(workerUrl: URL | undefined, landed: Files): Promise<{ judgement: MergedRatchetJudgement; found: number }> {
  const passes = mergedRatchetFactsKept().passes;
  const judgement = await judgeMergedRatchetsInWorker(merge(landed), { workerUrl });
  // The caller has its answer first, and what the thread found follows it.
  for (let i = 0; i < 1000 && mergedRatchetFactsKept().passes === passes; i++) await delay(20);
  assert.equal(mergedRatchetFactsKept().passes, passes + 1, "the thread said what it had to read");
  return { judgement, found: mergedRatchetFactsKept().found };
}
const held = (j: MergedRatchetJudgement) => j.rows.map((r) => [r.gate, r.field, r.merged]);

/** The bundle with each of the two searches writing down the very text it is about to search, so a test sees the work itself. */
function recordingBundle(): { url: URL; searched: () => { imports: string[]; copies: string[] } } {
  const log = join(dir, "searched.ndjson"), file = join(dir, "recording.mjs");
  const note = (kind: string, text: string) => `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify([${JSON.stringify(kind)}, ${text}]) + "\\n");`;
  let code = readFileSync(bundle, "utf8");
  const graphText = code.match(/graphFileParses \+= 1;\s*const content = stripComments\(([^;]+)\);/)?.[1];
  assert.ok(graphText, "control: the bundle reads the text whose graph facts it parses");
  for (const [start, kind, text] of [["graphFileParses += 1;", "imports", graphText], ["function fixtureCopyFacts(text) {", "copies", "text"]] as const) {
    assert.equal(code.split(start).length, 2, `control: one place in the bundle starts the search for ${kind}`);
    code = code.replace(start, () => `${start} ${note(kind, text)}`);
  }
  writeFileSync(file, code);
  return {
    url: pathToFileURL(file),
    searched: () => {
      const rows = (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line) as [string, string]);
      rmSync(log, { force: true });
      const of = (kind: string) => rows.filter((row) => row[0] === kind).map((row) => row[1]).sort();
      return { imports: of("imports"), copies: of("copies") };
    },
  };
}

test("W1-T19059 criterion 1: a judgement searches only the texts that the judgement before it had not read", { timeout: 240_000 }, async () => {
  const { url, searched } = recordingBundle();
  const run = async (landed: Files) => {
    const { judgement, found } = await judgeIn(url, landed);
    assert.deepEqual(judgement, judgeMergedRatchets(merge(landed)), "the judgement made in place");
    const texts = searched();
    assert.equal(found, texts.imports.length + texts.copies.length, "the count it reports is the searches it made");
    return texts;
  };
  const all = (...texts: Array<string | undefined>) => texts.map((text) => text!).sort();
  const old = MAIN["test/old.test.ts"], first = use("../src/a.js"), second = `${first}export {};\n`;

  // Each module is searched for imports, and each suite for imports and for copied fixtures.
  assert.deepEqual(await run({ "test/new.test.ts": first }), { imports: all(MAIN[`${RUN_TASK}.ts`], MAIN["src/a.ts"], old, first), copies: all(old, first) });
  assert.ok(mergedRatchetFactsKept().bytes > 0);
  assert.deepEqual(await run({ "test/new.test.ts": first }), { imports: [], copies: [] }, "the same merge again searches nothing");
  assert.deepEqual(await run({ "test/renamed.test.ts": first }), { imports: [], copies: [] }, "a known text under another name is not searched again");
  assert.deepEqual(await run({ "test/new.test.ts": second }), { imports: [second], copies: [second] }, "a changed suite is searched, alone");
  assert.deepEqual(await run({ "test/new.test.ts": second, "src/b.ts": "export const b = 2;\n" }), { imports: ["export const b = 2;\n"], copies: [] }, "a new module is searched, alone");

  // A merge that crosses the import ceiling is counted against main too: two graphs in one judgement, and both are kept.
  const crossing = { "test/new.test.ts": usesRunTask, "test/old.test.ts": `${old!}export {};\n`, "src/a.ts": "export const a = 2;\n" };
  const { imports } = await run(crossing);
  assert.ok(crossing["src/a.ts"] && imports.includes(crossing["src/a.ts"]) && imports.includes(crossing["test/new.test.ts"]), "control: the crossing merge brings new texts");
  assert.deepEqual(held(judgeMergedRatchets(merge(crossing))), [["affected-reach", "importerCount", 2]], "control: it crosses");
  assert.deepEqual(await run(crossing), { imports: [], copies: [] }, "the same crossing again searches neither tree");
});

test("W1-T19059 criterion 2: with every other file already known, a planted import, a planted copy and a moved text are still counted", { timeout: 240_000 }, async () => {
  await judge({ "test/new.test.ts": use("../src/a.js") });
  assert.deepEqual(held((await judge({ "test/new.test.ts": usesRunTask })).judgement), [["affected-reach", "importerCount", 2]]);
  assert.deepEqual(held((await judge({ "test/new.test.ts": use("../src/a.js") + copy("cutWorktree") })).judgement), [["fixture-copy", "repoBuilderFunctionNames", 2]]);
  // One text under two roots: a path in a string is an edge in a suite and data in a module, so it is read once for each.
  const names = `export const at = "${RUN_TASK}.ts";\n`;
  await judge({ "test/new.test.ts": names });
  assert.equal((await judge({ "src/moved.ts": names, "test/other.test.ts": use("../src/a.js") })).found, 3);
});

test("W1-T19059 criterion 3: a thread that gives no answer leaves nothing for the next one, which reads every file itself", { timeout: 240_000 }, async () => {
  const added = { "test/new.test.ts": use("../src/a.js") };
  await judge(added);
  assert.ok(mergedRatchetFactsKept().bytes > 0, "control: something was kept");
  const crashed = await judgeMergedRatchetsInWorker(merge(added), { workerUrl: new URL('data:text/javascript,throw new Error("forced crash")') });
  assert.equal(crashed.verdict, "unread");
  assert.equal(mergedRatchetFactsKept().bytes, 0);
  assert.equal((await judge(added)).found, 6);
});

test("W1-T19059 criterion 4: facts that another version of the counting code found are never used, in a bundle or from source", { timeout: 240_000 }, async () => {
  const added = { "test/new.test.ts": use("../src/a.js") + copy("cutWorktree") };
  assert.deepEqual(held((await judge(added)).judgement), [["fixture-copy", "repoBuilderFunctionNames", 2]]);
  // The next version no longer counts a Worktree builder. With the kept facts it would hold this merge.
  const text = readFileSync(bundle, "utf8");
  const next = join(dir, "next-version.mjs");
  writeFileSync(next, text.replace("|Clone|Worktree|", "|Clone|"));
  assert.notEqual(readFileSync(next, "utf8"), text, "control: the counting code changed");
  const changed = await judgeIn(pathToFileURL(next), added);
  assert.deepEqual([changed.judgement.verdict, changed.found], ["clean", 6]);
  // And back: what the changed version found does not free the merge here.
  assert.deepEqual(held((await judge(added)).judgement), [["fixture-copy", "repoBuilderFunctionNames", 2]]);
  const kept = mergedRatchetFactsKept().bytes;
  assert.equal((await judgeIn(undefined, added)).found, 6, "a thread started from source reads every file");
  assert.equal(mergedRatchetFactsKept().bytes, kept, "and leaves what the bundle kept");
});
