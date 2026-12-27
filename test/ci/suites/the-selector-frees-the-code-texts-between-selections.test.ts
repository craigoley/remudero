// W1-T18478: core's daemon kept the text of every tracked code file between two selections, 210 MiB for each version of
// the code it had last read. The texts are now free to go once no selection uses them, and are read again a few at a time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { affectedGraphFileParses, buildAffectedSuitesGraph, readAffectedSuitesInput, readAffectedSuitesInputAsync } from "#src/lib/affected-suites.js";
import { fullCollection } from "#src/lib/daemon-memory-policy.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FILES = 250;
const TEXT_BYTES = 40_000;
const ALIASES = { "#src/*": "./src/*" };
/** What each kept file imports; a relative specifier written out here would count as this file's own. */
const KEPT = ["./", "kept-0.js"].join("");

/** A checkout with FILES code files, each with a text no other fixture has. */
function checkout(kind: string): GitRepo {
  const repo = gitRepo({ kind, seedCommit: false });
  mkdirSync(join(repo.dir, "src"), { recursive: true });
  for (let at = 0; at < FILES; at++) {
    writeFileSync(join(repo.dir, "src", `kept-${at}.ts`), `// ${kind} ${at}\n${"x".repeat(TEXT_BYTES)}\nimport "${KEPT}";\n`);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "fixture");
  return repo;
}

/** Let the current job, which keeps a dereferenced text alive, end; then collect all that is free. */
async function collected(): Promise<void> {
  await new Promise((resume) => setImmediate(resume));
  fullCollection();
}

/**
 * The live heap before a selection, while its input is in use, and after it, with each selection's reads from the disk. In a
 * process of its own: CI runs hundreds of suites in one, and what they allocate or free meanwhile is no part of this.
 */
const MEASURE = `
import { buildAffectedSuitesGraph, readAffectedSuitesInput } from "#src/lib/affected-suites.js";
import { fullCollection } from "#src/lib/daemon-memory-policy.js";
const dir = process.env.FIXTURE_DIR;
const heap = async () => {
  await new Promise((resume) => setImmediate(resume));
  fullCollection();
  return process.memoryUsage().heapUsed;
};
const before = await heap();
let input = readAffectedSuitesInput(dir, []);
const first = input.diskReads;
buildAffectedSuitesGraph(input.files, [], ${JSON.stringify(ALIASES)});
const inUse = (await heap()) - before;
const second = readAffectedSuitesInput(dir, []).diskReads;
input = undefined;
const after = (await heap()) - before;
console.log(JSON.stringify({ first, inUse, second, after, third: readAffectedSuitesInput(dir, []).diskReads }));
`;

interface Measured { first: number; inUse: number; second: number; after: number; third: number }

function measure(dir: string): Measured {
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", MEASURE],
    { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, FIXTURE_DIR: dir } })) as Measured;
}

test("W1-T18478: the code texts are free to go once no selection uses them, and are shared while one does", () => {
  const repo = checkout("texts-between");
  try {
    const all = FILES * TEXT_BYTES;
    const run = measure(repo.dir);
    assert.equal(run.first, FILES);
    assert.ok(run.inUse > all * 0.9, `control: the texts are held while an input is in use, ${run.inUse} of ${all} bytes`);
    assert.equal(run.second, 0, "a second selection shares them");
    assert.ok(run.after < all / 10, `${run.after} bytes kept of ${all} bytes of text`);
    assert.equal(run.third, FILES, "and the next selection reads them again");
  } finally {
    repo.cleanup();
  }
});

test("W1-T18478: a file read again after its text was freed is not parsed again, and its edges are the same", async () => {
  const repo = checkout("parsed-once");
  try {
    const first = buildAffectedSuitesGraph(readAffectedSuitesInput(repo.dir, []).files, [], ALIASES).importers;
    await collected();
    const parsed = affectedGraphFileParses();
    const again = readAffectedSuitesInput(repo.dir, []);
    assert.equal(again.diskReads, FILES, "control: the texts had been freed");
    assert.deepEqual(buildAffectedSuitesGraph(again.files, [], ALIASES).importers, first);
    assert.equal(affectedGraphFileParses(), parsed);
  } finally {
    repo.cleanup();
  }
});

test("W1-T18478: two selections that start together read each file once between them, and the loop turns while they read", async () => {
  const repo = checkout("two-together");
  const real = fs.readFileSync;
  const readsAtTurn = new Map<number, number>();
  let turns = 0;
  let reading = true;
  const turn = (): void => { if (reading) { turns += 1; setImmediate(turn); } };
  try {
    fs.readFileSync = ((...args: Parameters<typeof real>) => {
      if (String(args[0]).startsWith(join(repo.dir, "src"))) readsAtTurn.set(turns, (readsAtTurn.get(turns) ?? 0) + 1);
      return real(...args);
    }) as typeof real;
    syncBuiltinESMExports();
    setImmediate(turn);
    const [a, b] = await Promise.all([readAffectedSuitesInputAsync(repo.dir, []), readAffectedSuitesInputAsync(repo.dir, [])]);
    assert.equal(a.diskReads! + b.diskReads!, FILES);
    assert.deepEqual([...a.files.keys()], [...b.files.keys()]);
    // Each selection stops after 100 reads of its own, and both may read between two turns.
    const longest = Math.max(...readsAtTurn.values());
    assert.ok(longest <= 200, `${longest} of ${FILES} reads without a turn of the loop`);
  } finally {
    reading = false;
    fs.readFileSync = real;
    syncBuiltinESMExports();
    repo.cleanup();
  }
});
