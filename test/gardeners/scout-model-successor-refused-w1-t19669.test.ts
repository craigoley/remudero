import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { buildModelReleaseWatch, CLAUDE_PRICING_URL } from "#src/lib/claude-release-watch.js";
import type { Config } from "#src/lib/config.js";
import { CODEX_RELEASE_STATE_FILENAME } from "#src/lib/model-availability.js";
import { claudeAliasLeadOf, claudeModelDisplayName, loadMounts, mountsPath } from "#src/lib/mounts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CODEX_BIN = "/fixture/codex";
const SUCCESSOR = "gpt-6-luna";

async function measure(t: TestContext, initializeAfterMs?: number) {
  const { dir: stateDir } = ownedFixtureDir(t, "scout-codex-start");
  const capabilities = loadMounts(mountsPath(REPO_ROOT)).capabilities!;
  const leads = Object.keys(capabilities.claudeCandidates ?? {}).map((capability) => claudeAliasLeadOf(capabilities, capability)!);
  const pricing = ["## Model pricing", "| Model | Base input tokens | Output tokens |", "| - | - | - |",
    ...leads.map((id) => `| Claude ${claudeModelDisplayName(id)} | $4 / MTok | $20 / MTok |`)].join("\n");
  const lifecycle = ["## Model status", "| API model name | Current state |", "| - | - |",
    ...leads.map((id) => `| ${id} | Active |`)].join("\n");
  const watch = buildModelReleaseWatch({ checkoutRoot: REPO_ROOT, stateDir,
    readDoc: async (url) => url === CLAUDE_PRICING_URL ? pricing : lifecycle });
  const config: Config = { claudeBin: "/unused", root: stateDir, workerProviders: { enabled: ["codex"], codexBin: CODEX_BIN } };
  const rows: Array<{ step: string; [key: string]: unknown }> = [];

  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 25) });
  const spawn = t.mock.method(childProcess, "spawn", (bin: string, args: string[]) => {
    assert.equal(bin, CODEX_BIN);
    assert.deepEqual(args, ["app-server", "--listen", "stdio://"]);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let initialize: NodeJS.Timeout | undefined;
    const reply = (id: number, result: unknown) => stdout.write(JSON.stringify({ id, result }) + "\n");
    stdin.on("data", (data: Buffer) => {
      const request = JSON.parse(data.toString()) as { id?: number; method: string };
      if (request.method === "initialize" && initializeAfterMs !== undefined) {
        initialize = setTimeout(() => reply(request.id!, {}), initializeAfterMs);
      }
      if (request.method === "account/rateLimits/read") reply(request.id!, {});
      if (request.method === "model/list") reply(request.id!, { data: [{ id: SUCCESSOR }] });
    });
    return Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new PassThrough(), kill: () => { clearTimeout(initialize); return true; },
    });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  let settled = false;
  const result = watch({ config, routedModels: ["gpt-5.6-luna"], statePath: join(stateDir, "model-successor-watch.json"),
    ledger: (row) => rows.push(row) })
    .finally(() => { settled = true; });
  for (let elapsed = 0; elapsed < 120_000 && !settled; elapsed += 1_000) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
  }
  assert.ok(settled, "the catalog read must settle within the startup budget");
  return { reading: await result, rows, starts: spawn.mock.callCount(), stateDir };
}

test("W1-T19669: model.successor.refused no longer recurs", async (t) => {
  const { reading, rows, stateDir } = await measure(t, 14_000);
  assert.equal(reading.status, "measured", reading.refusedReason);
  assert.deepEqual(reading.successors.map(({ model, sources }) => ({ model, sources })), [
    { model: SUCCESSOR, sources: ["codex"] },
  ]);
  const saved = JSON.parse(readFileSync(join(stateDir, CODEX_RELEASE_STATE_FILENAME), "utf8"));
  assert.deepEqual(saved.listed, [SUCCESSOR]);
  assert.equal(rows.filter(({ step }) => step === "model.successor.refused").length, 0);
  assert.ok(rows.some(({ step, model, codex_read_ms }) =>
    step === "model.successor.read" && model === SUCCESSOR && codex_read_ms === 14_000));
});

test("W1-T19669: the symptom is still recorded when its failure occurs", async (t) => {
  const { reading, rows, starts, stateDir } = await measure(t);
  assert.equal(starts, 2);
  assert.equal(reading.status, "refused");
  assert.deepEqual(reading.successors, []);
  assert.match(reading.refusedReason ?? "", /timed out after 60000ms; unfinished: initialize/);
  assert.deepEqual(rows.filter(({ step }) => step === "model.successor.refused"), [
    { step: "model.successor.refused", reason: reading.refusedReason, codex_read_ms: 66_000, codex_second_try: false },
  ]);
  assert.equal(existsSync(join(stateDir, CODEX_RELEASE_STATE_FILENAME)), false);
});
