import assert from "node:assert/strict";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildBaseReproductionProbe } from "#test/helpers/run-task-test.js";

// OBSERVED 2026-12-29: one pull request with some 30 red files held every other pull request's probe of main for over an
// hour, though each file ran and ended. Every probe of this process shares one line; a probe takes one turn in it per file.
const MAIN = "b".repeat(40);
const MOVED = "c".repeat(40);
const pull = (prNumber: number) => ({ prNumber, headSha: "a".repeat(40) }) as OpenPrView;
const LONG = ["l1", "l2", "l3", "l4", "l5"].map((name) => `test/${name}.test.ts`);
const SHORT = "test/s.test.ts";

function probes(t: TestContext, failing: readonly string[] = [], broken: readonly string[] = []) {
  const root = ownedFixtureDir(t, "probe-turns").dir;
  const ran: string[] = [];
  const trees: string[] = [];
  let running = 0;
  let most = 0;
  const probe = buildBaseReproductionProbe({ root } as Config, join(root, "repo"), join(root, "ledger.ndjson"), () => {}, {
    git: async (args) => {
      if (!args.includes("add")) return;
      trees.push(basename(args.at(-2)!));
      if (broken.includes(args.at(-1)!)) throw new Error("no tree");
    },
    link: () => "linked", readFile: async () => "contents", readLedger: () => [], timeout: () => 60_000, clock: fixedClock(0),
    execute: async (proof, tree) => {
      most = Math.max(most, ++running);
      ran.push(`${basename(tree)} ${basename(proof.label, ".test.ts")}`);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      return failing.includes(proof.label) ? "fail" : "pass";
    } });
  return { probe, ran, trees, most: () => most };
}
const treeOf = (main: string) => `base-repro-${main.slice(0, 12)}`;

test("W1-T19823: a short list of test files on main gets its answer while a long list is still running", async (t) => {
  const h = probes(t, [LONG[0]!]);
  const [long, short] = await Promise.all([h.probe(pull(1), LONG, MAIN), h.probe(pull(2), [SHORT], MOVED)]);
  assert.deepEqual(h.ran.map((run) => run.split(" ")[1]), ["l1", "l1", "s", "l2", "l3", "l4", "l5"]);
  assert.deepEqual(short.map((file) => file.outcome), ["passes"]);
  assert.deepEqual(long.map((file) => file.outcome), ["fails", "passes", "passes", "passes", "passes"]);
});

test("W1-T19823: every file still runs alone and gets its own verdict, and a failed one runs a second time", async (t) => {
  const h = probes(t, [LONG[1]!, SHORT]);
  const [long, short] = await Promise.all([h.probe(pull(1), LONG, MAIN), h.probe(pull(2), [SHORT], MOVED)]);
  assert.equal(h.most(), 1);
  assert.deepEqual(long.map((file) => file.outcome), ["passes", "fails", "passes", "passes", "passes"]);
  assert.deepEqual(short.map((file) => file.outcome), ["fails"]);
  assert.deepEqual(h.ran.toSorted(), [...["l1", "l2", "l2", "l3", "l4", "l5"].map((name) => `${treeOf(MAIN)} ${name}`),
    ...["s", "s"].map((name) => `${treeOf(MOVED)} ${name}`)]);
});

test("W1-T19823: two lists on one commit share the answers and never a tree", async (t) => {
  const h = probes(t);
  const [first, second] = await Promise.all([h.probe(pull(1), LONG.slice(0, 3), MAIN), h.probe(pull(2), [LONG[2]!, SHORT], MAIN)]);
  assert.deepEqual([first, second].map((files) => files.map((file) => file.outcome)), [["passes", "passes", "passes"], ["passes", "passes"]]);
  assert.deepEqual(h.ran.map((run) => run.split(" ")[1]).toSorted(), ["l1", "l2", "l3", "s"], "no file runs twice");
  assert.deepEqual(h.trees, [treeOf(MAIN), `${treeOf(MAIN)}-2`]);
});

test("W1-T19823: a list whose tree can't be made gives no answer and holds up nobody", async (t) => {
  const h = probes(t, [], [MAIN]);
  const [long, short] = await Promise.all([h.probe(pull(1), LONG.slice(0, 2), MAIN), h.probe(pull(2), [SHORT], MOVED)]);
  assert.match(String(long.setup_error), /no tree/);
  assert.deepEqual(long.map((file) => file.outcome), ["unrunnable", "unrunnable"]);
  assert.deepEqual(short.map((file) => file.outcome), ["passes"]);
});
