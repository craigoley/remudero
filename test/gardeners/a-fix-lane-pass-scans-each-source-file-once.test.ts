/**
 * W1-T18965: A FIX-LANE PASS SCANS EACH SOURCE FILE ONCE.
 *
 * For each uncovered line the pass scanned the whole source file again, and split its text again for every function in
 * it: 8 CPU seconds for one line of a 2.7 MB file, so a pass did not end before core restarted. It also kept the text of
 * every file of every head it read.
 */
import assert from "node:assert/strict";
import { rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { FIX_LANE_EVIDENCE_FILE, readFixLaneEvidence, seamReader } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { createScanner } from "#src/lib/typescript-scanner.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const FILE = "src/lib/reader.ts";
/** Three functions a coverage line can fall in, each with a different answer. */
const BLOCK = (n: number) => `export function clean${n}(value: string, stop: () => void): string {
  try {
    rmSync(value);
  } catch (error) {
    return "failed ${n}";
  }
  try { stop(); } catch { return "stopped"; }
  return value;
}
export function report${n}(read = () => readFileSync("x")): string { return \`\${read()} é\`; }
`;
const SOURCE = `import { readFileSync, rmSync } from "node:fs";\n${Array.from({ length: 200 }, (_, n) => BLOCK(n)).join("")}`;
const lineIn = (block: number, line: number) => 1 + block * 10 + line;

test("W1-T18965 criterion 1: all lines of a file are answered from one scan, with no split of its text", (t) => {
  let scans = 0;
  const counting: typeof createScanner = (...args) => { scans++; return createScanner(...args); };
  const split = String.prototype.split;
  let splits = 0;
  t.mock.method(String.prototype, "split", function (this: string, ...args: Parameters<typeof split>) {
    if (this.length > 1_000) splits++;
    return Reflect.apply(split, this, args);
  });
  const read = seamReader(SOURCE, counting);
  for (let block = 0; block < 200; block += 7) {
    assert.equal(read(lineIn(block, 5)), "rmSync", `the catch arm of clean${block}`);
    assert.equal(read(lineIn(block, 7)), undefined, "a call that is passed in has its seam");
    assert.equal(read(lineIn(block, 8)), undefined, "a line in no catch arm and no default");
    assert.equal(read(lineIn(block, 10)), "readFileSync", `the default reader of report${block}`);
  }
  assert.equal(scans, 1);
  assert.equal(splits, 0);
  assert.equal(seamReader("const broken = `never closed")(1), undefined, "a text that cannot be scanned answers nothing");
  assert.equal(seamReader("function (")(1), undefined);
  assert.equal(seamReader("const a = 1; function")(1), undefined, "a function with no parameter list is no function");
});

const head = (n: number) => String(n).repeat(40);
const rowsOf = (...targets: Array<[string, string]>): LedgerRecord[] => targets.map(([sha, lines], i) => ({
  step: "fix.dispatch", pr_number: 10 + i, round_id: `r${i}`, ts: "2026-12-25T10:00:00.000Z", head_sha: sha,
  ci_failures: [{ check: "coverage-ratchet", signature: "diff-coverage: BLOCKED",
    logTail: `diff-coverage: BLOCKED -- this diff adds source line(s) with zero covering tests\n  - ${FILE}:${lines}` }],
}));

function answering(t: TestContext, text = SOURCE) {
  const shim = ghShim([{ when: `contents/${FILE}`, stdout: JSON.stringify({ encoding: "base64", content: Buffer.from(text).toString("base64") }) }]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({ PATH: `${shim.dir}:${process.env.PATH}`, RMD_GH_CACHE_HOME: join(shim.dir, "cache"), RMD_GH_SHARED_READ_GAP_MS: "0" })) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  return shim;
}

test("W1-T18965 criterion 1: rounds of one head that name other lines of a file share one scan of it", async (t) => {
  const shim = answering(t);
  const rows = rowsOf([head(1), `${lineIn(0, 5)}`], [head(2), `${lineIn(1, 5)}`], [head(1), `${lineIn(0, 10)}\n  - ${FILE}:${lineIn(2, 5)}`], [head(1), `${lineIn(0, 7)}`]);
  let scans = 0;
  const evidence = await readFixLaneEvidence({ owner: "acme", repo: "remudero" }, rows, undefined, shim.dir, (source) => { scans++; return seamReader(source); });
  assert.equal(scans, 2, "one scan for each head's file");
  assert.equal(shim.calls().length, 2, "and one read");
  assert.deepEqual([5, 10, 7].map((line) => evidence.seamAt!(head(1), FILE, lineIn(0, line))), ["rmSync", "readFileSync", null]);
  assert.equal(evidence.seamAt!(head(1), FILE, lineIn(2, 5)), "rmSync");
  assert.equal(evidence.seamAt!(head(2), FILE, lineIn(1, 5)), "rmSync");
});

test("W1-T18965 criterion 2: a head's text is gone before anything of the next head is read", async (t) => {
  const MIB = 1024 * 1024, text = `${SOURCE}// ${"x".repeat(4 * MIB)}\n`;
  const shim = answering(t, text);
  const rows = [1, 2, 3].map((n) => ({ ...rowsOf([head(n), "1"])[0]!, ci_failures: [{ check: "coverage-ratchet", signature: "diff-coverage: BLOCKED" }] }));
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const used = (): number => {
    gc();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
  };
  const atLog: number[] = [];
  const readCoverageLog = (sha: string): string => {
    atLog.push(used());
    return `diff-coverage: BLOCKED -- this diff adds source line(s) with zero covering tests\n  - ${FILE}:${lineIn(Number(sha[0]), 5)}`;
  };
  const evidence = await readFixLaneEvidence({ owner: "acme", repo: "remudero", readCoverageLog }, rows, undefined, shim.dir);
  assert.deepEqual([1, 2, 3].map((n) => evidence.seamAt!(head(n), FILE, lineIn(n, 5))), ["rmSync", "rmSync", "rmSync"]);
  // The transport keeps its last answer, during a pass and after it, so the two readings differ by a kept text only.
  const kept = atLog[2]! - used();
  assert.ok(kept < 2 * MIB, `${(kept / MIB).toFixed(1)} MiB of finished heads held while the next head's log is read, of a text of 4 MiB`);
});

test("W1-T18965 criterion 2: a pass keeps the answers of the heads it read and none of their texts", async (t) => {
  const shim = answering(t);
  const catchLine = lineIn(0, 5), defaultLine = lineIn(0, 10);
  // Two rounds of one head name different lines: its text is read once.
  const rows = rowsOf([head(1), `${catchLine}`], [head(1), `${defaultLine}`], [head(2), `${catchLine}`]);
  const evidence = await readFixLaneEvidence({ owner: "acme", repo: "remudero" }, rows, undefined, shim.dir);
  assert.deepEqual([[head(1), catchLine], [head(1), defaultLine], [head(2), catchLine]].map(([sha, line]) => evidence.seamAt!(sha as string, FILE, line as number)),
    ["rmSync", "readFileSync", "rmSync"]);
  assert.equal(shim.calls().length, 2, "one read for each head");
  assert.equal(evidence.readHeadSource!(head(1), FILE), undefined);
  assert.equal(evidence.readHeadSource!(head(2), FILE), undefined);
});

test("W1-T18965 criterion 3: answers kept by the reader before this one stay valid, and those of an unknown reader are read again", async (t) => {
  const shim = answering(t);
  const line = lineIn(0, 5), rows = rowsOf([head(1), `${line}`]), path = join(shim.dir, FIX_LANE_EVIDENCE_FILE);
  const keptBy = (reader: unknown) => writeFileSync(path, JSON.stringify({ reader, logs: {}, seams: { [head(1)]: { [`${FILE}:${line}`]: "keptAnswer" } } }));
  const answer = async () => (await readFixLaneEvidence({ owner: "acme", repo: "remudero" }, rows, undefined, shim.dir)).seamAt!(head(1), FILE, line);

  keptBy("1b78456122a69e5a"); // the key core's own file carried on 2026-12-25
  assert.equal(await answer(), "keptAnswer");
  assert.deepEqual(shim.calls(), [], "a kept head is not read from GitHub again");

  for (const reader of ["seam-reader-1", "1b78456122a69e5a0", undefined]) {
    keptBy(reader);
    assert.equal(await answer(), "rmSync", `${String(reader)} is not trusted`);
  }
  const reader = (JSON.parse(readFileSync(path, "utf8")) as { reader: string }).reader;
  keptBy(reader);
  assert.equal(await answer(), "keptAnswer", "and this reader trusts its own file");
});
