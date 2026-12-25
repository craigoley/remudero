import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { readCodexModelCatalog, watchSuccessorModels, type CodexCatalogTiming } from "#src/lib/model-availability.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const CONFIG = { claudeBin: "/unused", root: "/unused", workerProviders: { enabled: ["codex"], codexBin: "/unused" } } as unknown as Config;
const REPLIES = [{ id: 1, result: {} }, { id: 2, result: {} }, { id: 3, result: { data: [{ id: "gpt-6-luna" }] } }];

/** Reads the catalog on a faked clock; start number n answers `answersAfterMs[n]` later, or never. */
async function readWith(t: TestContext, answersAfterMs: Array<number | undefined>) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const killed: number[] = [];
  const timings: CodexCatalogTiming[] = [];
  let starts = 0;
  const spawn = () => {
    const n = starts++;
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => { killed.push(n); return true; },
    });
    const after = answersAfterMs[n];
    if (after !== undefined) setTimeout(() => { for (const reply of REPLIES) stdout.write(`${JSON.stringify(reply)}\n`); }, after);
    return child as never;
  };
  let settled = false;
  const outcome = readCodexModelCatalog(CONFIG, { spawn, onTiming: (timing) => timings.push(timing) })
    .then((models) => ({ models, error: undefined }), (error: Error) => ({ models: undefined, error: error.message }))
    .finally(() => { settled = true; });
  for (let at = 0; at < 120_000 && !settled; at += 1_000) {
    t.mock.timers.tick(1_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  t.mock.timers.reset();
  assert.ok(settled, "the read ends within two minutes");
  return { ...(await outcome), timings, killed, starts };
}

test("a Codex start slower than ten seconds still yields the catalog", async (t) => {
  const read = await readWith(t, [14_000, undefined]);
  assert.deepEqual(read.models, ["gpt-6-luna"]);
  assert.deepEqual(read.timings, [{ codex_read_ms: 14_000, codex_second_try: false }]);
  assert.deepEqual(read.killed.sort(), [0, 1], "both starts are stopped");
});

test("a Codex start that hangs is replaced by a second one", async (t) => {
  const read = await readWith(t, [undefined, 3_000]);
  assert.deepEqual(read.models, ["gpt-6-luna"]);
  assert.deepEqual(read.timings, [{ codex_read_ms: 9_000, codex_second_try: true }]);
  assert.deepEqual(read.killed.sort(), [0, 1], "both starts are stopped");
});

test("a Codex that never answers still refuses, after two starts and no more", async (t) => {
  const read = await readWith(t, [undefined, undefined]);
  assert.match(read.error ?? "", /timed out after 60000ms; unfinished: initialize/);
  assert.equal(read.starts, 2);
  assert.deepEqual(read.timings, [{ codex_read_ms: 66_000, codex_second_try: false }]);
});

test("the watch's rows say how long Codex took, on a good pass and on a refused one", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "codex-start");
  const pass = async (name: string, lines: unknown[]) => {
    const codexBin = join(root, name);
    writeFileSync(codexBin, `#!/bin/sh\nprintf '%s\\n' ${lines.map((line) => `'${JSON.stringify(line)}'`).join(" ")}\nsleep 2\n`, { mode: 0o700 });
    const rows: Array<Record<string, unknown>> = [];
    const config = { claudeBin: "/unused", root, workerProviders: { enabled: ["codex"], codexBin } } as unknown as Config;
    await watchSuccessorModels({ config, routedModels: ["gpt-5.6-luna"], statePath: join(root, `${name}.json`), ledger: (row) => void rows.push(row) });
    return rows;
  };
  for (const [name, step, lines] of [
    ["good", "model.successor.read", REPLIES],
    ["refused", "model.successor.refused", [REPLIES[0], REPLIES[1], { id: 3, error: { message: "no list" } }]],
  ] as const) {
    const [row, ...others] = await pass(name, [...lines]);
    assert.equal(row?.step, step);
    assert.equal(typeof row?.codex_read_ms, "number");
    assert.equal(row?.codex_second_try, false);
    assert.deepEqual(others, []);
  }
});
