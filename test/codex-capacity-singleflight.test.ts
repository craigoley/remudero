// @census-reads: test/codex-capacity-singleflight.test.ts — its own text
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import {
  clearCodexCapacityCache,
  readCodexCapacity,
  readCodexRuntime,
  readCodexRuntimeOffThread,
} from "#src/lib/worker-provider.js";
import type { Config } from "#src/lib/config.js";
import type { CapabilityLadder } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type RpcRequest = { id?: number; method?: string };
type FakeIo = { stdout: PassThrough; stderr: PassThrough; proc: EventEmitter };

const MODELS = [
  { id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
  { id: "gpt-5.6-terra", displayName: "GPT-5.6-Terra", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
  { id: "gpt-5.3-codex-spark", displayName: "GPT-5.3-Codex-Spark", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
];

const LIMITS = {
  rateLimits: { limitId: "codex", primary: { usedPercent: 70 } },
  rateLimitsByLimitId: {
    codex: { limitId: "codex", primary: { usedPercent: 70 } },
    spark: { limitId: "spark", limitName: "GPT-5.3-Codex-Spark", primary: { usedPercent: 10 } },
  },
};

const CAPABILITIES: CapabilityLadder = {
  ladder: { economy: 1, balanced: 2, frontier: 3 },
  claude: { haiku: "economy", sonnet: "balanced", opus: "frontier" },
  codex: {
    economy: { low: ["gpt-5.3-codex-spark"], medium: ["gpt-5.3-codex-spark"], high: ["gpt-5.3-codex-spark"] },
    balanced: { low: ["gpt-5.6-terra"], medium: ["gpt-5.6-terra"], high: ["gpt-5.6-terra"] },
    frontier: { low: ["gpt-5.6-sol"], medium: ["gpt-5.6-sol"], high: ["gpt-5.6-sol"] },
  },
};

function config(home: string, capacityCacheMs = 60_000): Config {
  return {
    claudeBin: "/unused",
    root: "/tmp",
    workerProviders: {
      enabled: ["codex"],
      codexBin: "/bin/sh",
      codexHome: home,
      capacityCacheMs,
    },
  };
}

function fakeAppServer(
  onRequest: (request: RpcRequest, io: FakeIo) => void,
  onKill: () => void,
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    kill: () => {
      onKill();
      return true;
    },
  });
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").trim().split("\n")) {
      if (line) onRequest(JSON.parse(line) as RpcRequest, { stdout, stderr, proc });
    }
  });
  return proc;
}

function successfulServer(onKill: () => void) {
  return fakeAppServer((request, { stdout }) => {
    if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: LIMITS })}\n`);
    if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: MODELS, nextCursor: null } })}\n`);
  }, onKill);
}

test("three concurrent ordinary cold reads share one app-server while preserving each caller's model policy", async () => {
  clearCodexCapacityCache();
  let spawns = 0;
  let kills = 0;
  const spawn = () => {
    spawns += 1;
    return successfulServer(() => { kills += 1; }) as never;
  };
  const cfg = config("/tmp/codex-singleflight-cold");

  const [economy, balanced, frontier] = await Promise.all([
    readCodexCapacity(cfg, { requestedModel: "haiku", requestedEffort: "low", capabilities: CAPABILITIES, spawn }),
    readCodexCapacity(cfg, { requestedModel: "sonnet", requestedEffort: "medium", capabilities: CAPABILITIES, spawn }),
    readCodexCapacity(cfg, { requestedModel: "opus", requestedEffort: "high", capabilities: CAPABILITIES, spawn }),
  ]);

  assert.equal(spawns, 1);
  assert.equal(kills, 1);
  assert.deepEqual(
    [economy, balanced, frontier].map((reading) => [reading.model, reading.effort]),
    [
      ["gpt-5.3-codex-spark", "low"],
      ["gpt-5.6-terra", "medium"],
      ["gpt-5.6-sol", "high"],
    ],
  );
});

test("W1-T3435 criterion 1: a stalled primary is recovered by one fresh hedge and each child is reaped once", async () => {
  clearCodexCapacityCache();
  let spawns = 0;
  let kills = 0;
  const spawn = () => {
    spawns += 1;
    if (spawns === 1) {
      return fakeAppServer((request, { stdout }) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
      }, () => { kills += 1; }) as never;
    }
    return successfulServer(() => { kills += 1; }) as never;
  };
  const cfg = config("/tmp/codex-singleflight-timeout-retry");

  const [economy, balanced, frontier] = await Promise.all([
    readCodexCapacity(cfg, { timeoutMs: 20, requestedModel: "haiku", requestedEffort: "low", capabilities: CAPABILITIES, spawn }),
    readCodexCapacity(cfg, { timeoutMs: 20, requestedModel: "sonnet", requestedEffort: "medium", capabilities: CAPABILITIES, spawn }),
    readCodexCapacity(cfg, { timeoutMs: 20, requestedModel: "opus", requestedEffort: "high", capabilities: CAPABILITIES, spawn }),
  ]);

  assert.equal(spawns, 2, "all ordinary callers must share one first attempt and one retry");
  assert.equal(kills, 2, "the timed-out and successful children must each be reaped once");
  assert.deepEqual(
    [economy, balanced, frontier].map((reading) => [reading.readable, reading.model, reading.effort]),
    [
      [true, "gpt-5.3-codex-spark", "low"],
      [true, "gpt-5.6-terra", "medium"],
      [true, "gpt-5.6-sol", "high"],
    ],
  );
  for (const reading of [economy, balanced, frontier]) {
    assert.match(reading.detail ?? "", /recovered by hedge after 12ms; primary: still pending/);
  }
});

test("a stalled primary whose setup consumes the hedge interval still starts the fresh hedge", async () => {
  clearCodexCapacityCache();
  let spawns = 0;
  let kills = 0;
  let now = 1_000;
  const spawn = () => {
    spawns += 1;
    if (spawns === 1) {
      return fakeAppServer((request, { stdout }) => {
        if (request.id === 1) {
          // The primary timeout is already armed when this synchronous setup delay runs. Before
          // the hedge was anchored at primary start, the overdue primary timer won before a hedge
          // could be registered under coverage instrumentation.
          now += 8;
          stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        }
      }, () => { kills += 1; }) as never;
    }
    return successfulServer(() => { kills += 1; }) as never;
  };

  const result = await readCodexCapacity(config("/tmp/codex-hedge-setup-delay"), {
    timeoutMs: 5,
    capabilities: CAPABILITIES,
    now: () => now,
    spawn,
  });

  assert.equal(result.readable, true);
  assert.equal(spawns, 2, "the overdue primary must still receive exactly one fresh hedge");
  assert.equal(kills, 2, "the stalled primary and winning hedge are each reaped once");
  assert.match(result.detail ?? "", /recovered by hedge after 3ms; primary: still pending/);
});

test("W1-T3435 criterion 2: a prompt success or terminal failure starts no hedge", async () => {
  // W1-T17618: timeoutMs 20 left a 12ms hedge delay; a loaded runner that took longer than that to
  // deliver the prompt reply started a legitimate hedge and the spawn counts read 2. 200ms (hedge
  // 120ms) leaves the margin the property test below enforces. Measured reason for 20->200: the
  // hedge delay is 0.6 x timeoutMs (12ms -> 120ms), the old margin was 12ms, and the pinning test
  // below shows a reply landing past that delay spawns a second child (2 spawns, not 1). The bound
  // is not weakened: both assertions still require exactly 1 spawn and 1 kill.
  clearCodexCapacityCache();
  let successSpawns = 0;
  let successKills = 0;
  const successful = await readCodexCapacity(config("/tmp/codex-hedge-prompt-success"), {
    timeoutMs: 200,
    capabilities: CAPABILITIES,
    spawn: () => {
      successSpawns += 1;
      return successfulServer(() => { successKills += 1; }) as never;
    },
  });
  assert.equal(successful.readable, true);
  assert.equal(successSpawns, 1);
  assert.equal(successKills, 1);

  clearCodexCapacityCache();
  let terminalSpawns = 0;
  let terminalKills = 0;
  const terminal = await readCodexCapacity(config("/tmp/codex-hedge-terminal-no-fanout"), {
    timeoutMs: 200,
    capabilities: CAPABILITIES,
    spawn: () => {
      terminalSpawns += 1;
      return fakeAppServer((request, { stdout }) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, error: { message: "rate refused" } })}\n`);
      }, () => { terminalKills += 1; }) as never;
    },
  });
  assert.equal(terminal.readable, false);
  assert.match(terminal.detail ?? "", /rate refused/);
  assert.equal(terminalSpawns, 1);
  assert.equal(terminalKills, 1);
});

test("W1-T17618 pins the cause of the intermittent failure", async () => {
  // Force the failing order deterministically: the injected clock says the hedge delay elapsed
  // before the primary's reply was delivered, which is what a slow runner does to a 12ms hedge.
  clearCodexCapacityCache();
  let now = 1_000;
  let spawns = 0;
  const lateReply = await readCodexCapacity(config("/tmp/codex-hedge-late-reply"), {
    timeoutMs: 200,
    capabilities: CAPABILITIES,
    now: () => now,
    spawn: () => {
      spawns += 1;
      if (spawns === 1) now += 150; // beyond the 120ms hedge delay, before any reply is delivered
      return successfulServer(() => undefined) as never;
    },
  });
  assert.equal(lateReply.readable, true);
  assert.equal(spawns, 2, "a primary whose reply lands after the hedge delay legitimately starts a hedge");

  // The same exchange on an unstalled clock starts none, so only the timing margin differs.
  clearCodexCapacityCache();
  let promptSpawns = 0;
  const prompt = await readCodexCapacity(config("/tmp/codex-hedge-prompt-reply"), {
    timeoutMs: 200,
    capabilities: CAPABILITIES,
    now: () => 1_000,
    spawn: () => {
      promptSpawns += 1;
      return successfulServer(() => undefined) as never;
    },
  });
  assert.equal(prompt.readable, true);
  assert.equal(promptSpawns, 1);
});

test("W1-T3435 criterion 3: two bounded hedged exchanges fail closed and enter the existing failure backoff", async () => {
  clearCodexCapacityCache();
  let spawns = 0;
  let kills = 0;
  const spawn = () => {
    spawns += 1;
    return fakeAppServer((request, { stdout }) => {
      if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    }, () => { kills += 1; }) as never;
  };
  const cfg = config("/tmp/codex-singleflight-double-timeout");
  const deps = { timeoutMs: 100, capabilities: CAPABILITIES, spawn, now: () => 1_000 };

  const failed = await readCodexCapacity(cfg, deps);
  assert.equal(failed.readable, false);
  assert.deepEqual(failed.windows, []);
  assert.match(failed.detail ?? "", /primary: .*timed out.*hedge: .*timed out/s);
  assert.equal(spawns, 2, "the failed fresh read spends its one bounded hedge before backing off");
  assert.equal(kills, 2);

  const backedOff = await readCodexCapacity(cfg, deps);
  assert.equal(backedOff.readable, false);
  assert.match(backedOff.detail ?? "", /failure backoff/);
  assert.equal(spawns, 2, "failure backoff must not admit a third child");
});

test("W1-T3435 criterion 4: ordinary callers share one hedged exchange while forceRefresh stays independent", async () => {
  clearCodexCapacityCache();
  let spawns = 0;
  let kills = 0;
  const spawn = () => {
    spawns += 1;
    if (spawns === 1) {
      return fakeAppServer((request, { stdout }) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
      }, () => { kills += 1; }) as never;
    }
    return successfulServer(() => { kills += 1; }) as never;
  };
  const cfg = config("/tmp/codex-hedge-singleflight-force-refresh");
  const ordinary = Promise.all([
    readCodexCapacity(cfg, { timeoutMs: 20, requestedModel: "haiku", requestedEffort: "low", capabilities: CAPABILITIES, spawn }),
    readCodexCapacity(cfg, { timeoutMs: 20, requestedModel: "sonnet", requestedEffort: "medium", capabilities: CAPABILITIES, spawn }),
  ]);
  const boundary = await readCodexCapacity(cfg, {
    timeoutMs: 20,
    forceRefresh: true,
    requestedModel: "opus",
    requestedEffort: "high",
    capabilities: CAPABILITIES,
    spawn,
  });
  const [economy, balanced] = await ordinary;

  assert.equal(boundary.readable, true);
  assert.equal(economy.readable, true);
  assert.equal(balanced.readable, true);
  assert.equal(spawns, 3, "one ordinary primary, one independent force refresh, and one shared hedge");
  assert.equal(kills, 3);
});

test("a pre-aborted Codex app-server exchange is cancelled and reaped before RPC writes", async () => {
  const controller = new AbortController();
  controller.abort();
  let kills = 0;
  let requests = 0;

  const result = await readCodexRuntime(config("/tmp/codex-pre-aborted-exchange"), "/bin/sh", {
    timeoutMs: 20,
    signal: controller.signal,
    spawn: () => fakeAppServer(() => { requests += 1; }, () => { kills += 1; }) as never,
  });

  assert.ok("provider" in result);
  assert.equal(result.readable, false);
  assert.match(result.detail ?? "", /app-server hedge cancelled/);
  assert.equal(kills, 1, "the child must be killed exactly once even when the signal starts aborted");
  assert.equal(requests, 0, "the exchange must not write initialize after accepting cancellation");
});

test("malformed app-server stdout fails closed without spending the transient timeout retry", async () => {
  clearCodexCapacityCache();
  let spawns = 0;
  let kills = 0;
  const result = await readCodexCapacity(config("/tmp/codex-singleflight-malformed-no-retry"), {
    timeoutMs: 5,
    capabilities: CAPABILITIES,
    spawn: () => {
      spawns += 1;
      return fakeAppServer((request, { stdout }) => {
        if (request.id === 1) stdout.write("not-json\n");
      }, () => { kills += 1; }) as never;
    },
  });

  assert.equal(result.readable, false);
  assert.match(result.detail ?? "", /malformed app-server stdout/);
  assert.equal(spawns, 1);
  assert.equal(kills, 1);
});

test("ordinary failures back off without reviving stale headroom, then one post-expiry caller retries", async () => {
  clearCodexCapacityCache();
  let now = 1_000;
  let mode: "success" | "stall" = "success";
  let spawns = 0;
  let kills = 0;
  const spawn = () => {
    spawns += 1;
    if (mode === "success") return successfulServer(() => { kills += 1; }) as never;
    return fakeAppServer((request, { stdout }) => {
      if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    }, () => { kills += 1; }) as never;
  };
  const cfg = config("/tmp/codex-singleflight-backoff", 20);
  // Leave enough wall-clock room for the hedge timer to fire before the primary timeout; a
  // five-millisecond bound races the event loop and made this census test report either one or
  // two failed children depending on runner load.
  const deps = { now: () => now, timeoutMs: 20, capabilities: CAPABILITIES, spawn };

  const initial = await readCodexCapacity(cfg, { ...deps, requestedModel: "sonnet", requestedEffort: "medium" });
  assert.equal(initial.readable, true);
  now += 21;
  mode = "stall";
  const failed = await readCodexCapacity(cfg, { ...deps, requestedModel: "sonnet", requestedEffort: "medium" });
  assert.equal(failed.readable, false);
  assert.deepEqual(failed.windows, []);
  assert.match(failed.detail ?? "", /account\/rateLimits\/read.*model\/list/);

  const backedOff = await readCodexCapacity(cfg, { ...deps, requestedModel: "opus", requestedEffort: "high" });
  assert.equal(backedOff.readable, false);
  assert.deepEqual(backedOff.windows, [], "the earlier successful quota must not reappear after a failed fresh probe");
  assert.match(backedOff.detail ?? "", /failure backoff/);
  assert.equal(spawns, 3, "the failed fresh read starts one hedge before backing off");

  now += 20;
  mode = "success";
  const [retried, joined] = await Promise.all([
    readCodexCapacity(cfg, { ...deps, requestedModel: "sonnet", requestedEffort: "medium" }),
    readCodexCapacity(cfg, { ...deps, requestedModel: "opus", requestedEffort: "high" }),
  ]);
  assert.equal(retried.readable, true);
  assert.equal(joined.readable, true);
  assert.equal(spawns, 4);
  assert.equal(kills, 4);
});

test("failure backoff is capped at ten seconds even when the success cache is longer", async () => {
  clearCodexCapacityCache();
  let now = 0;
  let mode: "success" | "stall" = "stall";
  let spawns = 0;
  let kills = 0;
  const spawn = () => {
    spawns += 1;
    if (mode === "success") return successfulServer(() => { kills += 1; }) as never;
    return fakeAppServer((request, { stdout }) => {
      if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    }, () => { kills += 1; }) as never;
  };
  const cfg = config("/tmp/codex-singleflight-ten-second-cap", 60_000);
  // timeoutMs is 200, not 5: the ten-second BACKOFF CAP under test is driven entirely by the
  // injected `now` below, not by this value, so raising it changes no assertion. It exists only to
  // bound each exchange's own abort, and at 5 the hedge (codexCapacityHedgeDelay(5) === 3ms) had a
  // 2ms margin from that abort — inside real timer jitter under coverage instrumentation, so a late
  // hedge timer could lose the race and drop a spawn the assertions below count (W1-T3599). 200
  // clears the margin the property test below enforces (hedge 120ms, margin 80ms) with headroom.
  const deps = { now: () => now, timeoutMs: 200, capabilities: CAPABILITIES, spawn };

  assert.equal((await readCodexCapacity(cfg, deps)).readable, false);
  now = 9_999;
  assert.match((await readCodexCapacity(cfg, deps)).detail ?? "", /failure backoff/);
  assert.equal(spawns, 2);
  now = 10_000;
  mode = "success";
  assert.equal((await readCodexCapacity(cfg, deps)).readable, true);
  assert.equal(spawns, 3);
  assert.equal(kills, 3);
});

test("forceRefresh bypasses success, failure-backoff, and an ordinary in-flight exchange", async () => {
  clearCodexCapacityCache();
  let spawns = 0;
  let kills = 0;
  const cfg = config("/tmp/codex-force-refresh", 10);
  const successSpawn = () => {
    spawns += 1;
    return successfulServer(() => { kills += 1; }) as never;
  };

  await readCodexCapacity(cfg, { spawn: successSpawn, capabilities: CAPABILITIES });
  await readCodexCapacity(cfg, { forceRefresh: true, spawn: successSpawn, capabilities: CAPABILITIES });
  assert.equal(spawns, 2, "force refresh must bypass a fresh successful cache entry");

  clearCodexCapacityCache();
  spawns = 0;
  kills = 0;
  const stalledSpawn = () => {
    spawns += 1;
    return fakeAppServer((request, { stdout }) => {
      if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    }, () => { kills += 1; }) as never;
  };
  const failed = await readCodexCapacity(cfg, { timeoutMs: 5, spawn: stalledSpawn, capabilities: CAPABILITIES });
  assert.equal(failed.readable, false);
  const refreshed = await readCodexCapacity(cfg, { forceRefresh: true, spawn: successSpawn, capabilities: CAPABILITIES });
  assert.equal(refreshed.readable, true);
  assert.equal(spawns, 3, "force refresh must bypass failure backoff after the failed read's one retry");

  clearCodexCapacityCache();
  spawns = 0;
  kills = 0;
  let held: FakeIo | undefined;
  const mixedSpawn = () => {
    spawns += 1;
    if (spawns === 1) {
      return fakeAppServer((request, io) => {
        if (request.id === 1) {
          held = io;
          io.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        }
      }, () => { kills += 1; }) as never;
    }
    return successfulServer(() => { kills += 1; }) as never;
  };
  const ordinary = readCodexCapacity(cfg, { timeoutMs: 100, spawn: mixedSpawn, capabilities: CAPABILITIES });
  const boundary = await readCodexCapacity(cfg, { forceRefresh: true, spawn: mixedSpawn, capabilities: CAPABILITIES });
  assert.equal(boundary.readable, true);
  assert.equal(spawns, 2, "an attribution boundary must not join an ordinary in-flight probe");
  assert.ok(held);
  held.stdout.write(`${JSON.stringify({ id: 2, result: LIMITS })}\n`);
  held.stdout.write(`${JSON.stringify({ id: 3, result: { data: MODELS, nextCursor: null } })}\n`);
  assert.equal((await ordinary).readable, true);
  assert.equal(kills, 2);
});

test("an overdue Codex deadline drains a queued app-server reply before declaring headroom unreadable", async () => {
  let monotonicMs = 0;
  let kills = 0;
  const pending = readCodexRuntime(config("/tmp/codex-overdue-stdout"), "/bin/sh", {
    timeoutMs: 5,
    monotonicNow: () => monotonicMs,
    spawn: () => fakeAppServer((request, { stdout }) => {
      if (request.id === 1) setImmediate(() => stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`));
      if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: LIMITS })}\n`);
      if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: MODELS, nextCursor: null } })}\n`);
    }, () => { kills += 1; }) as never,
  });
  monotonicMs = 2_000;
  const resumeAfter = Date.now() + 20;
  while (Date.now() < resumeAfter) { /* force the overdue timer ahead of setImmediate */ }
  const result = await pending;
  assert.equal("provider" in result, false, "a valid queued reply must remain readable");
  if (!("provider" in result)) assert.equal(result.models.length, MODELS.length);
  assert.equal(kills, 1, "the completed child is reaped once");
});

test("an overdue Codex deadline with no reply still fails closed after the stdout grace", async () => {
  let kills = 0;
  let monotonicMs = 0;
  const pending = readCodexRuntime(config("/tmp/codex-overdue-no-reply"), "/bin/sh", {
    timeoutMs: 5,
    monotonicNow: () => monotonicMs,
    spawn: () => fakeAppServer(() => undefined, () => { kills += 1; }) as never,
  });
  monotonicMs = 2_000;
  const result = await pending;
  assert.equal("provider" in result, true);
  if ("provider" in result) {
    assert.equal(result.readable, false);
    assert.match(result.detail ?? "", /stdout grace/);
  }
  assert.equal(kills, 1);
});

function installIsolatedCapacityAppServer(root: string, initializeReplyDelayMs: number) {
  const bin = join(root, "fake-codex");
  const started = join(root, "started");
  const release = join(root, "release");
  const completed = join(root, "completed");
  writeFileSync(bin, `#!/usr/bin/env node
const { existsSync, renameSync, writeFileSync } = require("node:fs");
let buffer = "";
const replies = [];
function reply(request, result) {
  replies.push({ id: request.id, method: request.method });
  if (replies.length === 2) {
    const pending = ${JSON.stringify(completed + ".pending")};
    writeFileSync(pending, JSON.stringify(replies), { flag: "wx" });
    renameSync(pending, ${JSON.stringify(completed)});
  }
  process.stdout.write(JSON.stringify({ id: request.id, result }) + "\\n");
}
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const end = buffer.indexOf("\\n");
    if (end < 0) break;
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    const request = JSON.parse(line);
    if (request.id === 1) {
      writeFileSync(${JSON.stringify(started)}, "initialize-received");
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        setTimeout(() => process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n"), ${initializeReplyDelayMs});
      }, 5);
    }
    if (request.id === 2) {
      reply(request, ${JSON.stringify(LIMITS)});
    }
    if (request.id === 3) {
      reply(request, { data: ${JSON.stringify(MODELS)}, nextCursor: null });
    }
  }
});
`);
  chmodSync(bin, 0o755);
  return { bin, started, release, completed };
}

test("isolated capacity fixture publishes a complete witness before its terminal reply can trigger teardown", { timeout: 10_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-capacity-witness-"));
  const { bin, release, completed } = installIsolatedCapacityAppServer(root, 0);
  writeFileSync(release, "go");
  const child = spawn(process.execPath, [bin], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    rmSync(root, { recursive: true, force: true });
  });
  let buffer = "";
  const terminal = new Promise<{ id: number }>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) break;
        const row = JSON.parse(buffer.slice(0, end)) as { id: number };
        buffer = buffer.slice(end + 1);
        if (row.id === 3) {
          child.kill("SIGKILL"); // The fixture consumer may tear down immediately after the final reply.
          resolve(row);
        }
      }
    });
  });
  assert.equal(existsSync(completed), false, "positive control: no exchange has published a witness");
  for (const request of [{ id: 1, method: "initialize" }, { id: 2, method: "account/rateLimits/read" }, { id: 3, method: "model/list" }]) {
    child.stdin.write(JSON.stringify(request) + "\n");
  }
  assert.equal((await terminal).id, 3, "the terminal native protocol reply was actually observed");
  await closed;
  assert.deepEqual(JSON.parse(readFileSync(completed, "utf8")), [
    { id: 2, method: "account/rateLimits/read" }, { id: 3, method: "model/list" },
  ], "a terminal reply must never expose an absent or partially written witness");
});

async function realCapacityExchangeDuringBlockedLoop(initializeReplyDelayMs: number) {
  clearCodexCapacityCache();
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-isolated-capacity-"));
  const { bin, started, release, completed } = installIsolatedCapacityAppServer(root, initializeReplyDelayMs);
  const cfg = config(root);
  cfg.workerProviders!.codexBin = bin;
  let pending: Promise<Awaited<ReturnType<typeof readCodexCapacity>>> | undefined;
  try {
    assert.ok(!existsSync(completed), "positive control: no probe has run in this fresh fixture");
    let parentTurnRan = false;
    setImmediate(() => { parentTurnRan = true; });
    // Release before starting the real probe, then block without yielding a parent turn.
    // Waiting asynchronously for initialize spent the RPC deadline on fixture coordination;
    // a delayed parent could observe its marker only after the real probe had timed out.
    writeFileSync(release, "go");
    pending = readCodexCapacity(cfg, { capabilities: CAPABILITIES, requestedModel: "sonnet", requestedEffort: "medium", timeoutMs: 3_000 });
    const blockedDeadline = performance.now() + 5_000;
    const blocked = new Int32Array(new SharedArrayBuffer(4));
    // Keep this agent synchronously blocked until a durable protocol witness, not for a latency SLO.
    // The monotonic deadline bounds a broken isolation path; the probe's three-second budget is unchanged.
    while (!existsSync(completed) && performance.now() < blockedDeadline) Atomics.wait(blocked, 0, 0, 10);
    assert.equal(parentTurnRan, false, "the daemon event loop did not service a scheduled turn before completion");
    const completedWhileBlocked = existsSync(completed);
    const result = await pending;
    assert.ok(existsSync(started), "positive control: the real app-server received initialize");
    assert.ok(completedWhileBlocked, `the isolated app-server must observe both RPC requests while the daemon loop is blocked: ${result.detail ?? 'native result returned'}`);
    assert.deepEqual(JSON.parse(readFileSync(completed, "utf8")), [
      { id: 2, method: "account/rateLimits/read" }, { id: 3, method: "model/list" },
    ], "the real child observed both protocol requests after release and before the parent resumed");
    assert.equal(result.readable, true, result.detail);
    assert.equal(result.model, "gpt-5.6-terra");
  } finally {
    await pending?.catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}

test("a real Codex capacity exchange completes while the daemon event loop is blocked", async () => {
  await realCapacityExchangeDuringBlockedLoop(0);
});

test("a real Codex capacity exchange still completes during a blocked loop after delayed RPC replies", async () => {
  // A valid reply within the unchanged three-second probe budget is not a one-second latency SLO.
  await realCapacityExchangeDuringBlockedLoop(1_200);
});

test("an isolated Codex app-server that exits before its reply leaves headroom unreadable", async () => {
  clearCodexCapacityCache();
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-isolated-exit-"));
  const bin = join(root, "fake-codex");
  writeFileSync(bin, "#!/usr/bin/env node\nprocess.exit(9);\n");
  chmodSync(bin, 0o755);
  const cfg = config(root);
  cfg.workerProviders!.codexBin = bin;
  try {
    const result = await readCodexCapacity(cfg, { capabilities: CAPABILITIES, timeoutMs: 500 });
    assert.equal(result.readable, false);
    assert.deepEqual(result.windows, []);
    assert.match(result.detail ?? "", /app-server exited 9/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an isolated Codex probe reports a worker construction failure", async () => {
  const result = await readCodexRuntimeOffThread(config("/tmp"), "/unused", 100, () => {
    throw new Error("worker constructor failed");
  });
  assert.ok("provider" in result);
  assert.equal(result.readable, false);
  assert.match(result.detail ?? "", /worker failed to start: worker constructor failed/);
});

test("an isolated Codex probe preloads the harness's own tsx loader, never a cwd-resolved bare specifier", async () => {
  const probe = Object.assign(new EventEmitter(), { terminate: async () => 0 });
  let execArgv: string[] | undefined;
  const pending = readCodexRuntimeOffThread(config("/tmp"), "/unused", 100, (_url, options) => {
    execArgv = options?.execArgv;
    return probe as unknown as Worker;
  });
  probe.emit("message", { rateLimits: {}, models: [] });
  await pending;
  // W1-T12516: a bare `tsx` resolves from the target checkout's cwd, which may carry no tsx at all.
  assert.deepEqual(execArgv, ["--import", pathToFileURL(createRequire(join(REPO_ROOT, "package.json")).resolve("tsx")).href]);
});

test("an isolated Codex probe rejects malformed worker replies and reports cleanup failure", async (t) => {
  const diagnostics: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => diagnostics.push(parts.map(String).join(" ")));
  const probe = Object.assign(new EventEmitter(), {
    terminate: () => Promise.reject(new Error("cleanup failed")),
  });
  const pending = readCodexRuntimeOffThread(config("/tmp"), "/unused", 100, () => probe as unknown as Worker);
  probe.emit("message", { unexpected: true });
  const result = await pending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok("provider" in result);
  assert.equal(result.readable, false);
  assert.match(result.detail ?? "", /worker returned a malformed result/);
  assert.match(diagnostics.join("\n"), /codex.capacity_probe.terminate_failed.*cleanup failed/);
});

test("an isolated Codex probe fails closed when its outer watchdog expires", async () => {
  const probe = Object.assign(new EventEmitter(), { terminate: async () => 0 });
  const result = await readCodexRuntimeOffThread(config("/tmp"), "/unused", 100, () => probe as unknown as Worker, 20);
  assert.ok("provider" in result);
  assert.equal(result.readable, false);
  assert.match(result.detail ?? "", /worker exceeded its outer deadline/);
});

test("timeout diagnostics name only the app-server phases still unfinished at the bound", async () => {
  const cases: Array<{
    name: string;
    respond: (request: RpcRequest, stdout: PassThrough) => void;
    expected: RegExp;
    absent: RegExp;
  }> = [
    {
      name: "initialize",
      respond: () => undefined,
      expected: /unfinished: initialize/,
      absent: /account\/rateLimits\/read|model\/list/,
    },
    {
      name: "both RPCs",
      respond: (request, stdout) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
      },
      expected: /unfinished: account\/rateLimits\/read, model\/list/,
      absent: /unfinished: initialize/,
    },
    {
      name: "model list",
      respond: (request, stdout) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: LIMITS })}\n`);
      },
      expected: /unfinished: model\/list/,
      absent: /unfinished: initialize|unfinished: account\/rateLimits\/read/,
    },
    {
      name: "rate limits",
      respond: (request, stdout) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: MODELS, nextCursor: null } })}\n`);
      },
      expected: /unfinished: account\/rateLimits\/read/,
      absent: /unfinished: initialize|unfinished: model\/list/,
    },
  ];

  for (const item of cases) {
    clearCodexCapacityCache();
    let spawns = 0;
    let kills = 0;
    const result = await readCodexCapacity(config(`/tmp/codex-timeout-${item.name}`), {
      timeoutMs: 5,
      spawn: () => {
        spawns += 1;
        return fakeAppServer((request, { stdout }) => item.respond(request, stdout), () => { kills += 1; }) as never;
      },
      capabilities: CAPABILITIES,
    });
    assert.equal(result.readable, false, item.name);
    assert.match(result.detail ?? "", item.expected, item.name);
    assert.doesNotMatch(result.detail ?? "", item.absent, item.name);
    assert.match(result.detail ?? "", /after 5ms/);
    assert.equal(spawns, 2, `${item.name}: one timed-out exchange must receive exactly one retry`);
    assert.equal(kills, 2, `${item.name}: each child must be killed exactly once`);
  }
});

test("RPC errors, process errors, exits, and pagination each tear down their app-server exactly once", async () => {
  const cases: Array<{
    name: string;
    respond: (request: RpcRequest, io: FakeIo) => void;
    expected: RegExp;
  }> = [
    {
      name: "RPC error",
      respond: (request, { stdout }) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, error: { message: "rate refused" } })}\n`);
      },
      expected: /rate refused/,
    },
    {
      name: "process error",
      respond: (request, { proc }) => {
        if (request.id === 1) proc.emit("error", new Error("app-server broke"));
      },
      expected: /app-server broke/,
    },
    {
      name: "exit",
      respond: (request, { stderr, proc }) => {
        if (request.id === 1) {
          stderr.write("exit evidence");
          proc.emit("exit", 9);
        }
      },
      expected: /exited 9: exit evidence/,
    },
    {
      name: "pagination",
      respond: (request, { stdout }) => {
        if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: LIMITS })}\n`);
        if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: [], nextCursor: "more" } })}\n`);
      },
      expected: /100-model page/,
    },
  ];

  for (const item of cases) {
    clearCodexCapacityCache();
    let kills = 0;
    const proc = fakeAppServer(item.respond, () => { kills += 1; });
    const result = await readCodexCapacity(config(`/tmp/codex-terminal-${item.name}`), {
      timeoutMs: 20,
      spawn: () => proc as never,
      capabilities: CAPABILITIES,
    });
    assert.equal(result.readable, false, item.name);
    assert.match(result.detail ?? "", item.expected, item.name);
    assert.equal(kills, 1, `${item.name}: the child must be killed exactly once`);
  }
});

// @source-text-subject — the next test's SUBJECT genuinely IS this very suite's own text: it reads
// every `timeoutMs` literal this file schedules a hedged app-server exchange with and asserts a
// margin property about them, rather than exercising a runtime race (W1-T3599).

// Duplicated from `codexCapacityHedgeDelay`/`CODEX_CAPACITY_HEDGE_DELAY_MS` in
// src/lib/worker-provider.ts, which are not exported. Exporting them for reuse here would be a
// larger, unbounded change to production code than this task's one concern (a fixture whose
// timeout left too little margin for its own hedge) — see W1-T3599's design note (iv). If the
// production formula ever changes, this duplicate drifts, and CAN ONLY drift towards this test
// failing loud (a smaller computed margin), never towards silently passing a race it should catch.
const CODEX_CAPACITY_HEDGE_DELAY_MS_DUPLICATE = 6_000;
function codexCapacityHedgeDelayDuplicate(timeoutMs: number): number {
  return Math.min(CODEX_CAPACITY_HEDGE_DELAY_MS_DUPLICATE, Math.max(1, Math.floor(timeoutMs * 0.6)));
}

// The margin every OTHER fixture in this suite is already trusted to clear: the W1-T3435 hedge
// tests have run `timeoutMs: 20` (hedge 12ms, margin 8ms) in CI without the race this task fixes.
// A fixture at or above this margin is safe by the same standing evidence; the raised fixture
// (200ms, margin 80ms) clears it with 10x headroom, matching the measured 0/20 safe arm.
const SAFE_HEDGE_MARGIN_MS = 8;

// Two fixtures carry the SAME race as the one this task fixes — a `timeoutMs` whose hedge margin
// is thin, feeding a `spawns` count with no companion duration text to catch a dropped hedge any
// other way — but were never the one CI observed failing, and fixing them is a second, unmeasured
// fixture change this task's single-literal scope (see its falsifier) does not cover. Naming them
// here means a THIRD such fixture cannot join unnoticed: this property test still reads every
// `timeoutMs` in the file, and any new offender not on this list fails loud. Tracked as a follow-up
// in W1-T3599's report, not silently carried.
const KNOWN_RESIDUAL_THIN_MARGIN_FIXTURES = new Set([
  "ordinary failures back off without reviving stale headroom, then one post-expiry caller retries",
  "forceRefresh bypasses success, failure-backoff, and an ordinary in-flight exchange",
]);

test("every singleflight capacity fixture leaves its hedge a margin outside timer jitter", () => {
  const selfPath = fileURLToPath(import.meta.url);
  const source = readFileSync(selfPath, "utf8");

  const testStarts: Array<{ title: string; index: number }> = [];
  const TEST_HEADER = /^test\(\s*"((?:[^"\\]|\\.)*)"/gm;
  for (let m = TEST_HEADER.exec(source); m; m = TEST_HEADER.exec(source)) {
    testStarts.push({ title: m[1], index: m.index });
  }
  assert.ok(testStarts.length >= 12, "positive control: the scan must find this file's own tests");

  const titleAt = (index: number): string => {
    let title = "(module scope)";
    for (const t of testStarts) {
      if (t.index > index) break;
      title = t.title;
    }
    return title;
  };
  const bodyFor = (title: string): string => {
    const start = testStarts.find((t) => t.title === title)!.index;
    const next = testStarts.find((t) => t.index > start)?.index ?? source.length;
    return source.slice(start, next);
  };

  const TIMEOUT_LITERAL = /timeoutMs:\s*(\d+)/g;
  let occurrences = 0;
  const seenByTitle = new Set<string>();
  for (let m = TIMEOUT_LITERAL.exec(source); m; m = TIMEOUT_LITERAL.exec(source)) {
    occurrences += 1;
    const title = titleAt(m.index);
    seenByTitle.add(title);
    const timeoutMs = Number(m[1]);
    const hedgeDelayMs = codexCapacityHedgeDelayDuplicate(timeoutMs);
    const margin = timeoutMs - hedgeDelayMs;
    if (margin >= SAFE_HEDGE_MARGIN_MS) continue;

    const body = title === "(module scope)" ? "" : bodyFor(title);
    const pinnedByDurationText = new RegExp(`after ${hedgeDelayMs}ms|after ${timeoutMs}ms`).test(body);
    const hedgeCountUnneeded = !/assert\.equal\(spawns, [2-9]/.test(body);
    const knownResidual = KNOWN_RESIDUAL_THIN_MARGIN_FIXTURES.has(title);

    assert.ok(
      pinnedByDurationText || hedgeCountUnneeded || knownResidual,
      `"${title}": timeoutMs ${timeoutMs} leaves only a ${margin}ms hedge margin, which is inside ` +
        "timer jitter (W1-T3599), and the fixture is neither pinned to the exact duration in its " +
        "own assertions, nor independent of the hedge firing, nor a tracked residual — either widen " +
        "its timeoutMs or add it to KNOWN_RESIDUAL_THIN_MARGIN_FIXTURES with a reason.",
    );
  }
  assert.ok(occurrences >= 14, "positive control: the scan must find this file's own timeoutMs literals");
  assert.ok(
    seenByTitle.has("failure backoff is capped at ten seconds even when the success cache is longer"),
    "positive control: the raised fixture must be among the literals this scan actually inspects",
  );
});
