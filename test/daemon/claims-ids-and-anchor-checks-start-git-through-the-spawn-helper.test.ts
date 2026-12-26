/**
 * Between 12:47Z and 14:40Z on 2026-12-26 core's main thread spent 192 s on task id reservations, 144 s on evidence
 * anchor checks and 115 s on dispatch claims, most of it in starting git. The spawn helper refused a call that asks for
 * SIGKILL after a grace, so those three started git themselves. The helper carries that grace now, and they use it.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { gitClaimRunnerAsync, gitDispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { gitGrepAnchorTrueAsync } from "#src/lib/inbox.js";
import { LoopBoundedChildTimeout } from "#src/lib/loop-bounded-child.js";
import * as spawnHelper from "#src/lib/spawn-helper.js";
import { gitReservationRunnerAsync } from "#src/lib/task-id-reservation.js";

type SpawnRequest = spawnHelper.SpawnRequest;
type SpawnResult = spawnHelper.SpawnResult;
const { execFileRouted, installSpawnHelper, startSpawnHelper } = spawnHelper;

const answered = (over: Partial<SpawnResult> = {}): SpawnResult =>
  ({ exitCode: 0, signal: null, stdout: "", stderr: "", via: "helper", sync_ms: 0, ...over });

/** Installs a stand-in helper that answers each request with `answer`, and records it. */
function standIn(t: TestContext, answer: SpawnResult = answered()): SpawnRequest[] {
  const requests: SpawnRequest[] = [];
  installSpawnHelper({ pid: undefined, unhealthy: () => undefined, noteDirect: () => assert.fail("the helper was passed over"),
    stop: () => undefined, run: async (request) => (requests.push(request), answer) });
  t.after(() => installSpawnHelper(undefined));
  return requests;
}

/** A child that ignores SIGTERM and says so once it is ready for it. */
const STUBBORN = ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('up'); setInterval(() => {}, 1000)"];

test("a claim, an id reservation and an anchor check each start git through the installed helper, with their own bound and grace", async (t) => {
  const requests = standIn(t);
  assert.deepEqual(await gitClaimRunnerAsync("/repo", { timeoutMs: 1_100, graceMs: 11 })(["ls-remote", "origin"]), { status: 0, stdout: "", stderr: "" });
  assert.deepEqual(await gitReservationRunnerAsync("/repo", { timeoutMs: 2_200, graceMs: 22, gitBin: "/bin/other-git" })(["fetch", "origin"]), { status: 0, stdout: "", stderr: "" });
  assert.equal(await gitGrepAnchorTrueAsync("/repo", "main", { description: "landed", pattern: "LANDED" }, 3_300), true);
  assert.deepEqual(requests.map((r) => [r.file, r.args?.slice(0, 3), r.cwd, r.timeoutMs, r.maxBuffer]), [
    ["git", ["-C", "/repo", "ls-remote"], undefined, 1_100, 1 << 26],
    ["/bin/other-git", ["-C", "/repo", "fetch"], undefined, 2_200, 1 << 26],
    ["git", ["grep", "-I", "-q"], "/repo", 3_300, 1 << 26],
  ]);
  assert.deepEqual(requests.map((r) => r.escalateAfterMs).slice(0, 2), [11, 22]);
  assert.ok((requests[2]?.escalateAfterMs ?? 0) > 0, "the anchor check keeps its grace");
});

test("a child that ignores its first signal is killed after the grace, through the helper and without it", async (t) => {
  const helper = startSpawnHelper();
  t.after(() => { installSpawnHelper(undefined); helper.stop(); });
  const options = { encoding: "utf8" as const, timeout: 1_500, escalateAfterMs: 50 };
  const killed = (err: unknown): boolean => err instanceof LoopBoundedChildTimeout && err.signal === "SIGKILL" && err.stdout === "up";
  installSpawnHelper(helper);
  assert.equal(spawnHelper.spawnRoute(options).why, undefined, "the helper takes a call that asks for a grace");
  await assert.rejects(execFileRouted(process.execPath, STUBBORN, options), killed);
  const direct = await spawnHelper.runDirect({ file: process.execPath, args: STUBBORN, timeoutMs: 1_500, escalateAfterMs: 50 });
  assert.deepEqual([direct.signal, direct.timedOut, direct.stdout], ["SIGKILL", true, "up"]);
});

test("a git answer that was lost with the helper is never read as an answer git gave", async (t) => {
  standIn(t, answered({ exitCode: null, error: "helper_died_in_flight" }));
  const read = await gitReservationRunnerAsync("/repo")(["ls-remote", "origin"]);
  assert.deepEqual(read, { status: 1, stdout: "", stderr: "spawn git helper_died_in_flight" });
  const reserver = gitDispatchClaimReserverAsync({ run: gitClaimRunnerAsync("/repo") });
  assert.equal(await reserver.attempt("W1-T9001", "a".repeat(40)), "unreachable", "neither created nor taken");
  await assert.rejects(gitGrepAnchorTrueAsync("/repo", "main", { description: "landed", pattern: "LANDED" }), /helper_died_in_flight/, "neither true nor false");
});

test("git's own exit status and words come back through the helper as they do from a direct start", async (t) => {
  const helper = startSpawnHelper();
  t.after(() => { installSpawnHelper(undefined); helper.stop(); });
  const asks = [["--version"], ["cat-file", "-p", "not-an-object"], ["no-such-command"]];
  const run = gitClaimRunnerAsync(process.cwd());
  const direct = [];
  for (const args of asks) direct.push(await run(args));
  installSpawnHelper(helper);
  const routed = [];
  for (const args of asks) routed.push(await run(args));
  assert.deepEqual(routed, direct);
  assert.deepEqual(routed.map((r) => r.status), [0, 128, 1]);
});
