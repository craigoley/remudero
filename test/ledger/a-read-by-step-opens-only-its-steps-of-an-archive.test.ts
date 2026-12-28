// W1-T19742. Every reader by step unpacked every archive whole until it got a digest of its own, and each new reader did
// the same again (OBSERVED 2026-12-28: 706 GiB in six hours). One file per archive now keeps its lines grouped by step.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { systemClock } from "#src/lib/clock.js";
import {
  auditStepBlocks, buildMissedStepBlocks, buildStepBlocks, ledgerStepBlocks, readStepBlocks, runStepBlocksPass, stepBlocksDirectory,
} from "#src/lib/ledger-step-blocks.js";
import { openLedgerUnion, readLedgerUnionRawLinesAsync, type LedgerCorpusEntry } from "#src/lib/ledger-union.js";

const NAMES = ["ledger.2026-01-01T00-00-00-000Z.ndjson.gz", "ledger.2026-01-02T00-00-00-000Z.ndjson.gz", "ledger.2026-01-03T00-00-00-000Z.ndjson.gz"];
const row = (n: number, step: unknown, extra: object = {}) => JSON.stringify({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), step, n, ...extra });
/** Awkward lines: a repeat, a step named inside another field, a step named twice, damage, no step, odd step names, U+2028 and blanks. */
const LINES = [
  row(1, "a"), row(2, "b"), row(1, "a"), row(3, "c", { note: "\"step\":\"a\"", inner: { step: "a" } }), "{\"step\":\"a\",\"n\":4,\"step\":\"b\"}",
  "{\"step\":\"a\",\"n\":", "[\"step\",\"a\"]", "null", row(5, 7), "{\"n\":6}", row(7, "__proto__"), row(8, "a", { text: "tab\\t line\u2028sep é 漢" }), "",
  `  ${row(9, "a")}  `, `${row(10, "a")}\r`, row(11, "constructor"), row(12, ""), row(13, "b.c"), row(14, "bxc"),
];
const ASKS = [["a"], ["b", "a"], ["__proto__", "constructor"], [""], ["b.c"], ["bxc", "c"], ["never written"]];

function corpus(t: TestContext, archives: string[][] = [LINES, [...LINES.slice(3), row(20, "a")], [row(30, "c"), row(1, "a")]]) {
  const dir = mkdtempSync(join(tmpdir(), "step-blocks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  archives.forEach((lines, i) => writeFileSync(join(dir, NAMES[i]!), gzipSync(lines.join("\n") + (i === 1 ? "" : "\n"))));
  writeFileSync(join(dir, "ledger.ndjson"), `${row(40, "a")}\n${row(20, "a")}\n`);
  return { dir, entries: archives.map((_, i): LedgerCorpusEntry => ({ path: join(dir, NAMES[i]!), form: "gzip" })) };
}

async function rows(dir: string, opts: Parameters<typeof openLedgerUnion>[1]) {
  const out: unknown[] = [];
  for await (const found of openLedgerUnion(dir, opts)) out.push(found);
  return out;
}
const PASS = { budgetMs: 60_000, pick: () => 0 };
const kept = (dir: string) => readdirSync(stepBlocksDirectory(dir)).sort();

test("W1-T19742: every read by step gives the same rows from the files by step as from the archives", async (t) => {
  const { dir } = corpus(t);
  assert.deepEqual(await runStepBlocksPass(dir, PASS).then(({ built, failed, left }) => ({ built, failed, left })), { built: 3, failed: [], left: 0 });
  for (const step of ASKS) {
    for (const opts of [{ step }, { step, dedupe: false }, { step, since: "2026-01-01T00:00:08Z" }, { step, dedupeWindowPerStep: 1 }]) {
      const store = ledgerStepBlocks(dir, step);
      const plain = await rows(dir, opts);
      assert.deepEqual(await rows(dir, { ...opts, rotationLines: store }), plain, JSON.stringify(opts));
      assert.deepEqual(store.counts(), { hits: opts.since ? store.counts().hits : 3, parsed: 0, writeFailed: 0, pruned: 0 });
    }
    const raw = await readLedgerUnionRawLinesAsync(dir, { step });
    const fromStore = await readLedgerUnionRawLinesAsync(dir, { step, rotationLines: ledgerStepBlocks(dir, step) });
    assert.deepEqual(fromStore.rawLines, raw.rawLines);
    assert.equal(raw.filesRead - fromStore.filesRead, 3, "no archive is opened");
  }
  assert.ok((await rows(dir, { step: ["a"] })).length > 4, "positive control: the step asked for is there");
});

test("W1-T19742: a large archive is packed in more than one block a step and keeps its order", async (t) => {
  const filler = "x".repeat(700);
  const lines = Array.from({ length: 30_000 }, (_, n) => row(n, `s${n % 40}${n % 3 === 0 ? "" : "big"}`, { filler: filler + n }));
  const { dir, entries } = corpus(t, [lines]);
  await buildStepBlocks(dir, entries[0]!);
  const want = lines.filter((line) => ["s1big", "s2big", "s3"].includes((JSON.parse(line) as { step: string }).step));
  assert.deepEqual(await readStepBlocks(dir, entries[0]!, ["s2big", "s3", "s1big"]), want);
  assert.equal((await auditStepBlocks(dir, entries[0]!)).result, "same");
});

test("W1-T19742: an index longer than one tail read is read whole", async (t) => {
  const lines = Array.from({ length: 9_000 }, (_, n) => row(n, `${Math.imul(n + 1, 2_654_435_761) >>> 0}.${Math.imul(n + 7, 1_597_334_677) >>> 0}`));
  const { dir, entries } = corpus(t, [lines]);
  await buildStepBlocks(dir, entries[0]!);
  const step = (JSON.parse(lines[4_321]!) as { step: string }).step;
  assert.deepEqual(await readStepBlocks(dir, entries[0]!, [step]), [lines[4_321]]);
});

test("W1-T19742: any damage to a file, or a changed archive, sends the reader back to the archive", async (t) => {
  const { dir, entries } = corpus(t);
  const entry = entries[0]!, path = join(stepBlocksDirectory(dir), `${NAMES[0]}.steps`);
  await runStepBlocksPass(dir, PASS);
  const whole = readFileSync(path), want = await readStepBlocks(dir, entry, ["a", "b", "c", "__proto__", "constructor", "", "b.c", "bxc"]);
  assert.ok(want !== undefined && want.length > 8);
  for (let at = 0; at < whole.length; at++) {
    const bad = Buffer.from(whole);
    bad[at]! ^= 0x41;
    writeFileSync(path, bad);
    const read = await readStepBlocks(dir, entry, ["a", "b", "c", "__proto__", "constructor", "", "b.c", "bxc"]);
    assert.ok(read === undefined || JSON.stringify(read) === JSON.stringify(want), `byte ${at} changed the answer`);
  }
  for (const size of [0, 5, whole.length - 1, whole.length >> 1]) {
    writeFileSync(path, whole.subarray(0, size));
    assert.equal(await readStepBlocks(dir, entry, ["a"]), undefined, `cut to ${size}`);
  }
  writeFileSync(path, whole);
  assert.ok(await readStepBlocks(dir, entry, ["a"]), "positive control: the whole file answers");
  writeFileSync(join(stepBlocksDirectory(dir), `${NAMES[1]}.steps`), whole);
  assert.equal(await readStepBlocks(dir, entries[1]!, ["a"]), undefined, "another archive's file");
  utimesSync(entry.path, 1, 1);
  assert.equal(await readStepBlocks(dir, entry, ["a"]), undefined, "an archive written again");
});

test("W1-T19742: an unreadable archive gets no file and is still reported unread, never empty", async (t) => {
  const { dir, entries } = corpus(t);
  writeFileSync(entries[1]!.path, readFileSync(entries[1]!.path).subarray(0, 60));
  const pass = await runStepBlocksPass(dir, PASS);
  assert.deepEqual([pass.built, pass.failed], [2, [NAMES[1]]]);
  assert.deepEqual(kept(dir), [`${NAMES[0]}.steps`, `${NAMES[2]}.steps`], "no part of a file is left behind");
  const unread: string[] = [];
  await rows(dir, { step: ["a"], rotationLines: ledgerStepBlocks(dir, ["a"]), onUnreadArchive: (path) => unread.push(path) });
  assert.deepEqual(unread, [entries[1]!.path]);
  assert.equal((await runStepBlocksPass(dir, { ...PASS, except: new Set(pass.failedAttempts) })).failed.length, 0, "not tried again as it is");
  assert.equal((await runStepBlocksPass(dir, PASS)).failed.length, 1, "positive control: tried without the exception");
  assert.equal((await auditStepBlocks(dir, entries[1]!)).result, "unread");
});

test("W1-T19742: a pass drops the files of merged archives, stops at its time and goes on at the next", async (t) => {
  const { dir, entries } = corpus(t);
  let clock = 0;
  const first = await runStepBlocksPass(dir, { budgetMs: 1, clock: { ...systemClock, now: () => clock++ }, pick: () => 0 });
  assert.deepEqual([first.built, first.left], [0, 3], "positive control: no time, no build");
  const second = await runStepBlocksPass(dir, { ...PASS, clock: { ...systemClock, now: (() => { let n = 0; return () => (n++ < 2 ? 0 : 1e9); })() } });
  assert.deepEqual([second.built, second.left, kept(dir)], [1, 2, [`${NAMES[2]}.steps`]], "the newest archive first");
  await runStepBlocksPass(dir, PASS);
  rmSync(entries[0]!.path);
  writeFileSync(join(stepBlocksDirectory(dir), "old.tmp"), "");
  utimesSync(join(stepBlocksDirectory(dir), "old.tmp"), 1, 1);
  writeFileSync(join(stepBlocksDirectory(dir), "new.tmp"), "");
  await runStepBlocksPass(dir, PASS);
  assert.deepEqual(kept(dir), [`${NAMES[1]}.steps`, `${NAMES[2]}.steps`, "new.tmp"]);
});

test("W1-T19742: a file that is whole but wrong is found, removed and named", async (t) => {
  const { dir, entries } = corpus(t);
  await runStepBlocksPass(dir, PASS);
  // The same name, size and time, and other rows: what a builder that groups wrongly would leave.
  const archive = entries[0]!.path, { mtimeMs, size } = statSync(archive), original = readFileSync(archive);
  let other = Buffer.alloc(0);
  for (let pad = 0; other.length !== size && pad < 4_000; pad++) other = Buffer.concat([gzipSync(`${row(1, "b")}\n`), gzipSync("\n".repeat(pad), { level: 0 })]);
  assert.equal(other.length, size, "positive control: the sizes agree");
  writeFileSync(archive, other);
  utimesSync(archive, mtimeMs / 1000, mtimeMs / 1000);
  assert.equal(statSync(archive).mtimeMs, mtimeMs);
  const pass = await runStepBlocksPass(dir, PASS);
  assert.deepEqual([pass.audited, pass.different], [1, [NAMES[0]]]);
  assert.ok(!kept(dir).includes(`${NAMES[0]}.steps`));
  assert.ok(original.length === size);
});

test("W1-T19742: only a process that asked to build starts a pass, and a miss reads the archive", async (t) => {
  const { dir } = corpus(t);
  mkdirSync(stepBlocksDirectory(dir), { recursive: true });
  t.after(() => buildMissedStepBlocks(undefined));
  const store = ledgerStepBlocks(dir, ["a"]);
  assert.deepEqual(await rows(dir, { step: ["a"], rotationLines: store }), await rows(dir, { step: ["a"] }));
  assert.deepEqual(kept(dir), []);
  const started: string[] = [];
  buildMissedStepBlocks((stateDir) => started.push(stateDir));
  await rows(dir, { step: ["a"], rotationLines: store });
  assert.deepEqual(started, [dir, dir, dir]);
  assert.equal(store.counts().parsed, 6);
  assert.throws(() => ledgerStepBlocks(dir, []), /at least one step/);
});

test("W1-T19742: after a merge of archives a read counts each row once and loses none", async (t) => {
  const { dir, entries } = corpus(t);
  await runStepBlocksPass(dir, PASS);
  const read = (withBlocks: boolean) => rows(dir, { step: ["a", "b"], ...(withBlocks ? { rotationLines: ledgerStepBlocks(dir, ["a", "b"]) } : {}) });
  const texts = (found: unknown[]) => found.map((one) => JSON.stringify(one)).sort();
  const before = texts(await read(true));
  const lines = entries.slice(0, 2).flatMap(({ path }) => gunzipSync(readFileSync(path)).toString("utf8").split("\n"));
  writeFileSync(entries[1]!.path, gzipSync([...new Set(lines)].join("\n")));
  rmSync(entries[0]!.path);
  assert.deepEqual(texts(await read(true)), before, "the merged archive has no file yet, and the old ones answer nothing");
  await runStepBlocksPass(dir, PASS);
  assert.deepEqual(texts(await read(true)), before);
  assert.deepEqual(await read(true), await read(false));
});
