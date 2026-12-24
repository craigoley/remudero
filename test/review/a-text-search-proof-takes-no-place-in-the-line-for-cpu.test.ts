/**
 * W1-T18587 — A PROOF THAT SEARCHES ONE FILE TAKES NO PLACE IN THE LINE FOR CPU. Every review proof asked for a CPU place
 * before it started, a grep of one file included, so a search of a fraction of a second waited up to 27 minutes behind
 * long test runs and then held a place a test could have used.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asyncProofSpawnerWith, execWhitelistedProofAsync, parseWhitelistedProof } from "#src/lib/review.js";

/** A checkout with one plan file, and a line for CPU that never moves and counts who joined it. */
function stoppedLine(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "rmd-search-proof-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "plan"));
  writeFileSync(join(cwd, "plan", "task.yaml"), "- id: DEMO-T1\n");
  const stop = new AbortController();
  let asked = 0;
  const spawn = asyncProofSpawnerWith((signal) => {
    asked++;
    return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  return { cwd, spawn, stop, asked: () => asked };
}

test("W1-T18587 criterion 1: a one-file search runs while the line for CPU stands still", { timeout: 60_000 }, async (t) => {
  const line = stoppedLine(t);
  const search = (text: string) => {
    const proof = parseWhitelistedProof(`grep: ${text} in plan/task.yaml`)!;
    assert.deepEqual([proof.command, proof.args], ["grep", ["-arn", "--", text, "plan/task.yaml"]], "the reader's own argv");
    // A search that joins the line would wait for good, so it is stopped and fails here.
    return execWhitelistedProofAsync({ ...proof, signal: AbortSignal.timeout(20_000) }, line.cwd, 10_000, line.spawn);
  };
  assert.equal(await search("id: DEMO-T1"), "pass");
  assert.notEqual(await search("id: DEMO-T2"), "pass", "a text that is not there is still not found");
  assert.equal(line.asked(), 0, "neither search asked for a place");
});

test("W1-T18587 criterion 2: invariant:everything-else-waits: a test, a folder search and a search with other arguments wait", async (t) => {
  const line = stoppedLine(t);
  const waiting: Array<[string, string[]]> = [
    [process.execPath, ["--test", "plan/task.yaml"]],
    ["grep", ["-arn", "--", "DEMO", "plan"]],
    ["grep", ["-arn", "--", "DEMO", "plan/absent.yaml"]],
    ["grep", ["-rE", "--", "DEMO", "plan/task.yaml"]],
    ["grep", ["-arn", "--", "DEMO", "plan/task.yaml", "plan"]],
  ];
  const settled: string[] = [];
  const runs = waiting.map(([command, args]) => line.spawn(command, args, line.cwd, 10_000, undefined, line.stop.signal)
    .then(() => { settled.push(args.join(" ")); }, () => {}));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(line.asked(), waiting.length, "each one asked for a place");
  assert.deepEqual(settled, [], "and none started without it");
  line.stop.abort(new Error("the fixture ends"));
  await Promise.all(runs);
  assert.deepEqual(settled, []);
});
