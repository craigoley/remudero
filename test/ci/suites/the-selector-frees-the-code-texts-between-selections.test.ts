// W1-T18478: core's daemon kept the text of every tracked code file between two selections, 210 MiB for each version of
// the code it had last read. The texts are now free to go once no selection uses them, and are read again a few at a time.
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { affectedGraphFileParses, buildAffectedSuitesGraph, readAffectedSuitesInput, readAffectedSuitesInputAsync } from "#src/lib/affected-suites.js";
import { fullCollection } from "#src/lib/daemon-memory-policy.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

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

/** The live heap once the current job, which keeps a dereferenced text alive, has ended. */
async function heapAfterCollection(): Promise<number> {
  await new Promise((resume) => setImmediate(resume));
  fullCollection();
  return process.memoryUsage().heapUsed;
}

test("W1-T18478: the code texts are free to go once no selection uses them, and are shared while one does", async () => {
  const repo = checkout("texts-between");
  try {
    const before = await heapAfterCollection();
    let input: ReturnType<typeof readAffectedSuitesInput> | undefined = readAffectedSuitesInput(repo.dir, []);
    assert.equal(input.diskReads, FILES);
    buildAffectedSuitesGraph(input.files, [], ALIASES);
    assert.ok((await heapAfterCollection()) - before > FILES * TEXT_BYTES * 0.9, "control: the texts are held while an input is in use");
    assert.equal(readAffectedSuitesInput(repo.dir, []).diskReads, 0, "a second selection shares them");
    input = undefined;
    const kept = (await heapAfterCollection()) - before;
    assert.ok(kept < (FILES * TEXT_BYTES) / 10, `${kept} bytes kept of ${FILES * TEXT_BYTES} bytes of text`);
    assert.equal(readAffectedSuitesInput(repo.dir, []).diskReads, FILES, "and the next selection reads them again");
  } finally {
    repo.cleanup();
  }
});

test("W1-T18478: a file read again after its text was freed is not parsed again, and its edges are the same", async () => {
  const repo = checkout("parsed-once");
  try {
    const first = buildAffectedSuitesGraph(readAffectedSuitesInput(repo.dir, []).files, [], ALIASES).importers;
    await heapAfterCollection();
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
