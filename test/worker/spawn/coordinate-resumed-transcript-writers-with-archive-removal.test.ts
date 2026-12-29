/**
 * W1-T15851: a resumed Claude session appends to its transcript and closes it, so between appends nothing but the daemon can
 * show the janitor that the file is in use. The janitor here is the real deploy/rmd-host-cleanup.sh, and its open-file probe
 * reports what this process really holds open; only the model is absent.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, promises, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, spawnWorker, workerContinuation } from "#src/lib/worker.js";
import { age, fixture, run } from "#test/helpers/host-cleanup-fixture.js";
import { archiveWorkerTranscript, listArchivedTranscripts } from "#test/helpers/run-task-test.js";

const EIGHT_DAYS = 8 * 24;
const SESSION = "11111111-2222-4333-8444-555555555555";

/** A janitor fixture whose home holds the fleet store, set as this process's HOME so the spawn links into it. */
function fleet(t: TestContext) {
  const fx = fixture();
  const priorHome = process.env.HOME;
  process.env.HOME = fx.home;
  t.after(() => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    rmSync(fx.root, { recursive: true, force: true });
  });
  const project = join(fx.home, ".claude/fleet-auth/claude/projects/-fixture-worktree");
  mkdirSync(project, { recursive: true });
  const root = join(fx.root, "daemon");
  mkdirSync(join(root, "state"), { recursive: true });
  const settingsFile = join(root, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  const args = {
    cwd: root, settingsFile, permissionMode: "bypassPermissions" as const, prompt: "fixture", resumeSessionId: SESSION,
    continuation: workerContinuation({ provider: "claude", text: "", blocks: [] }, "fixture", root),
    runId: "run-resume", taskId: "W1-T15851", config: { claudeBin: "/unused", root },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/fake/claude" }, home: root, exists: () => true, canExecute: () => true, locations: [] },
    },
    keychain: {
      platform: "linux" as NodeJS.Platform,
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }),
    },
  };
  return { fx, project, args };
}

type QueryFn = NonNullable<Parameters<typeof spawnWorker>[0]["queryFn"]>;

/** A resumed session that does `during` mid-turn and then succeeds. */
const session = (during: () => void | Promise<void>): QueryFn => (() => (async function* () {
  yield { type: "system", subtype: "init", session_id: SESSION, tools: [], plugins: [], mcp_servers: [] };
  await during();
  yield { type: "result", subtype: "success", session_id: SESSION, num_turns: 1, total_cost_usd: 0, result: "done" };
})()) as unknown as QueryFn;

test("a resumed transcript writer is not pruned while its transcript is open", async (t) => {
  const { fx, project, args } = fleet(t);
  const transcript = join(project, `${SESSION}.jsonl`);
  const neighbour = join(project, "99999999-idle.jsonl");
  for (const path of [transcript, neighbour]) {
    writeFileSync(path, "{}\n");
    age(path, EIGHT_DAYS);
  }
  // lsof for this process alone: the paths its descriptors really name.
  const lsof = join(fx.root, "bin/lsof-self");
  writeFileSync(lsof, `#!/usr/bin/env bash
if [ ! -d /proc/${process.pid}/fd ]; then exec lsof -a -p ${process.pid} -Fn; fi
for fd in /proc/${process.pid}/fd/*; do target="$(readlink "$fd")" && printf 'p${process.pid}\\nn%s\\n' "$target"; done
exit 0
`);
  chmodSync(lsof, 0o755);
  const sweep = () => run(fx, { RMD_CLEANUP_LSOF: lsof, RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_AGENT_SCRATCH: "" });

  let restartedIdleMs = Number.POSITIVE_INFINITY;
  let during: ReturnType<typeof sweep> | undefined;
  let survived = false;
  await spawnWorker({ ...args, queryFn: session(() => {
    restartedIdleMs = Date.now() - statSync(transcript).mtimeMs;
    age(transcript, EIGHT_DAYS); // a long turn with no append: only the open descriptor is left to protect it
    during = sweep();
    survived = existsSync(transcript);
  }) });

  assert.ok(restartedIdleMs < 60_000, `the resume restarts the idle window, was idle ${restartedIdleMs} ms`);
  assert.equal(during?.status, 0, during?.stderr);
  assert.equal(survived, true, during?.stdout);
  assert.match(during?.stdout ?? "", new RegExp(`^KEEP .*/${basename(transcript)}: held open by a process$`, "m"));
  assert.equal(existsSync(neighbour), false, "control: the same pass removes an idle transcript nobody holds");

  const after = sweep();
  assert.equal(after.status, 0, after.stderr);
  assert.equal(existsSync(transcript), false, `the hold ends with the worker\n${after.stdout}`);
});

test("a resume whose transcript cannot be opened still runs and says it is unprotected", async (t) => {
  const { project, args } = fleet(t);
  symlinkSync(`${SESSION}.jsonl`, join(project, `${SESSION}.jsonl`)); // a link to itself: listed, never openable
  const errors = t.mock.method(console, "error", () => {});

  const result = await spawnWorker({ ...args, queryFn: session(() => {}) });

  assert.equal(result.isError, false);
  const unheld = errors.mock.calls.map((call) => String(call.arguments[0]))
    .filter((line) => line.includes("worker.resumed_transcript_unheld"));
  assert.equal(unheld.length, 1);
  assert.match(unheld[0], new RegExp(`${SESSION}.*ELOOP`));
});

async function resumeWithDiagnostics(t: TestContext, args: ReturnType<typeof fleet>["args"]) {
  const errors = t.mock.method(console, "error", () => {});
  const result = await spawnWorker({ ...args, queryFn: session(() => {}) });
  const records = errors.mock.calls.map((call) => String(call.arguments[0]))
    .filter((line) => line.includes('"worker.resumed_transcript_'))
    .map((line) => JSON.parse(line));
  return { result, records };
}

test("W1-T19467 criterion 1: a resume that matches no transcript logs one unmatched record", async (t) => {
  const { project, args } = fleet(t);
  writeFileSync(join(project, "99999999-idle.jsonl"), "{}\n");
  const { records } = await resumeWithDiagnostics(t, args);

  assert.deepEqual(records.filter(({ event }) => event === "worker.resumed_transcript_unmatched"), [{
    event: "worker.resumed_transcript_unmatched",
    session_id: SESSION,
    reason: "no-transcript-file",
  }]);
});

test("W1-T19467 criterion 2: a missing transcript is never reported as an unopenable one", async (t) => {
  const { args } = fleet(t);
  const { records } = await resumeWithDiagnostics(t, args);

  assert.deepEqual(records.map(({ event }) => event), ["worker.resumed_transcript_unmatched"]);
});

test("W1-T19467 criterion 3: a matched transcript stays held open while the worker runs", async (t) => {
  const { project, args } = fleet(t);
  const filename = `${SESSION}.jsonl`;
  writeFileSync(join(project, filename), "{}\n");
  const open = t.mock.method(promises, "open");
  let transcriptHandle: Awaited<ReturnType<typeof promises.open>> | undefined;
  const result = await spawnWorker({ ...args, queryFn: session(async () => {
    const call = open.mock.calls.find(({ arguments: [path] }) => typeof path === "string" && basename(path) === filename);
    transcriptHandle = await call?.result;
    assert.ok(transcriptHandle && transcriptHandle.fd >= 0, "the transcript is open during the turn");
  }) });

  assert.equal(result.isError, false);
  assert.equal(transcriptHandle?.fd, -1, "the worker closes the transcript on exit");
});

test("W1-T19467 criterion 4: a resume with no matching transcript still completes unrefused", async (t) => {
  const { args } = fleet(t);
  const { result, records } = await resumeWithDiagnostics(t, args);

  assert.ok(records.some(({ event }) => event === "worker.resumed_transcript_unmatched"));
  assert.equal(result.isError, false);
});

test("W1-T19467 criterion 5: an unopenable transcript still logs the unheld record exactly once", async (t) => {
  const { project, args } = fleet(t);
  symlinkSync(`${SESSION}.jsonl`, join(project, `${SESSION}.jsonl`));
  const { records } = await resumeWithDiagnostics(t, args);

  assert.deepEqual(records.map(({ event }) => event), ["worker.resumed_transcript_unheld"]);
  assert.equal(records[0].session_id, SESSION);
  assert.match(records[0].reason, /ELOOP/);
});

test("transcript retention keeps the newest completed runs within the per-task bound", (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const archive = (taskId: string, runId: string, secondsAgo: number) => {
    const written = archiveWorkerTranscript(
      { root: fx.root, taskId, runId, rung: "implement", text: runId, retention: 2 }, () => {});
    assert.ok(written, `${runId} is archived`);
    const at = new Date(Date.now() - secondsAgo * 1000);
    utimesSync(written.path, at, at);
  };
  archive("W1-T2", "run-other", 500);
  ["run-1", "run-2", "run-3", "run-4"].forEach((runId, i) => archive("W1-T1", runId, 400 - i * 100));

  assert.deepEqual(listArchivedTranscripts(fx.root, "W1-T1").map((entry) => entry.runId), ["run-4", "run-3"]);
  assert.deepEqual(listArchivedTranscripts(fx.root, "W1-T2").map((entry) => entry.runId), ["run-other"]);
});
