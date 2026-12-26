// test/worker/a-waiting-child-says-what-its-memory-is-made-of.test.ts — a waiting run child names who holds its memory.
//
// OBSERVED 2026-12-25 (two host censuses): a waiting run child holds about 600 MiB in RAM and swap, 150 more than as its wait
// began, and its rows named only the JavaScript heap. These tests drive the split and the second reading; that builds, reviews
// and fix rounds use them is proved in the two a-run-child-* files beside this one.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { promisify } from "node:util";

import { AGENT_WAIT_SECOND_READING_MS, observeAgentWait, privateMemorySplit, type AgentWaitHeap } from "#src/lib/agent-wait-heap.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const KIB = 1024;
const HEAP: AgentWaitHeap = {
  heap_used_before_bytes: 5, heap_used_after_bytes: 2, heap_total_after_bytes: 3, external_bytes: 1, rss_before_bytes: 9, rss_after_bytes: 4, max_rss_bytes: 10, collect_ms: 1,
  forgotten_cache_bytes: 0, largest_forgotten_caches: "", cache_load_ms: 0,
};
const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/** One mapping as the kernel prints it, with a line of each kind the split must pass over. */
const mapping = (header: string, anonymousKb: number, swapKb: number): string =>
  `${header}\nRss: 9999 kB\nAnonymous: ${String(anonymousKb).padStart(8)} kB\nAnonHugePages: 77 kB\nSwap: ${String(swapKb).padStart(8)} kB\nSwapPss: 88 kB\n`;

test("W1-T18833 criterion 1: the split counts RAM and swap by owner, and leaves the fields out where there is no smaps", () => {
  const smaps = [
    mapping("00400000-05f1c000 r-xp 00000000 00:4f 1234                               /usr/local/bin/node", 0, 0),
    mapping("05f1c000-05f40000 rw-p 05b1c000 00:4f 1234                               /usr/local/bin/node", 140, 12), // its own copy of data pages
    mapping("7f1008000000-7f1008200000 rw-p 00000000 00:4f 77                         /usr/lib/libc.so.6", 16, 3), // a file at a multiple of 64 MiB
    mapping("7f100c000000-7f100c200000 rw-s 00000000 00:01 99                         /memfd:shared (deleted)", 0, 500),
    mapping("2a3f0000-31000000 rw-p 00000000 00:00 0                                  [heap]", 100, 20),
    mapping("7f1000000000-7f1000800000 rw-p 00000000 00:00 0 ", 30, 4), // a further arena: a multiple of 64 MiB
    mapping("7f1004000000-7f1004800000 rwxp 00000000 00:00 0 ", 5, 0), // V8's code range on the same multiple
    mapping("7f1010040000-7f1010080000 rw-p 00000000 00:00 0 ", 200, 60),
    mapping("7ffc1000a000-7ffc1002c000 rw-p 00000000 00:00 0                          [stack]", 8, 0),
  ].join("");
  assert.deepEqual(privateMemorySplit(() => smaps), {
    malloc_bytes: (100 + 20 + 30 + 4) * KIB,
    other_private_bytes: (140 + 12 + 16 + 3 + 5 + 200 + 60 + 8) * KIB,
    swap_bytes: (12 + 3 + 500 + 20 + 4 + 60) * KIB,
  });
  assert.deepEqual(privateMemorySplit(() => { throw new Error("ENOENT: /proc/self/smaps"); }), {});
});

test("W1-T18833 criterion 1: a real process names the owner of the memory it takes", { skip: process.platform !== "linux" }, () => {
  const before = privateMemorySplit();
  const held = Buffer.alloc(64 * 1024 * KIB, 1); // over glibc's mmap threshold, so it is a mapping of its own
  const after = privateMemorySplit();
  assert.equal(held[0], 1);
  assert.ok(before.malloc_bytes! > 0);
  assert.ok(after.other_private_bytes! - before.other_private_bytes! > 60 * 1024 * KIB, JSON.stringify({ before, after }));
  assert.ok(after.malloc_bytes! - before.malloc_bytes! < 16 * 1024 * KIB, JSON.stringify({ before, after }));
});

test("W1-T18833 criterion 1: in a real process every private page has an owner", { skip: process.platform !== "linux" }, () => {
  const text = readFileSync("/proc/self/smaps", "utf8");
  let priv = 0, inFiles = 0;
  for (const block of text.split(/\n(?=[0-9a-f]+-[0-9a-f]+ )/)) {
    const [, share, inode] = /^\S+ ...(.) \S+ \S+ (\d+)/.exec(block)!;
    const anonymous = Number(/^Anonymous: +(\d+) kB$/m.exec(block)?.[1] ?? 0) + Number(/^Swap: +(\d+) kB$/m.exec(block)?.[1] ?? 0);
    if (share !== "p") continue;
    priv += anonymous * KIB;
    if (inode !== "0") inFiles += anonymous * KIB;
  }
  const split = privateMemorySplit(() => text);
  assert.ok(inFiles > 0, "the control: this process wrote to its own copies of file pages");
  assert.equal(split.malloc_bytes! + split.other_private_bytes!, priv);
});

test("W1-T18833 criterion 2: a wait is read again after ten minutes, once, and a wait that ended sooner is not", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rows: Array<[string, Record<string, unknown>]> = [];
  const write = (step: string, fields: Record<string, unknown>): void => { rows.push([step, fields]); };
  observeAgentWait(async () => HEAP, write);
  const endShortWait = observeAgentWait(async () => { throw new Error("no collector"); }, write);
  await settle();
  assert.deepEqual(rows, [["run.agent_wait_heap", { ...HEAP }], ["run.agent_wait_heap", { error: "no collector" }]]);
  t.mock.timers.tick(AGENT_WAIT_SECOND_READING_MS - 1);
  endShortWait();
  assert.equal(rows.length, 2, "nothing is read before the ten minutes are over");
  t.mock.timers.tick(AGENT_WAIT_SECOND_READING_MS);
  assert.equal(rows.length, 3, "one second reading, from the wait that lasted");
  const [step, fields] = rows[2]!;
  assert.equal(step, "run.agent_wait_memory");
  assert.equal(fields.after_ms, 600_000);
  for (const field of ["heap_used_bytes", "heap_total_bytes", "external_bytes", "rss_bytes"]) assert.ok((fields[field] as number) > 0, field);
  if (process.platform === "linux") assert.ok((fields.malloc_bytes as number) > 0 && (fields.other_private_bytes as number) > 0);
});

test("W1-T18833 criterion 3: a pending second reading does not keep a finished process alive", { timeout: 60_000 }, async () => {
  const program = `const { observeAgentWait } = await import("#src/lib/agent-wait-heap.js");
    observeAgentWait(async () => ({}), (step) => console.log(step));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program],
    { cwd: REPO_ROOT, timeout: 45_000 });
  assert.equal(stdout.trim(), "run.agent_wait_heap", "it wrote its first row and exited by itself");
});
