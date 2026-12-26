/**
 * While a container recycle still waits for a fix round or a live review, a build that steps aside only leaves its lane empty.
 * So a build keeps working until the recycle's own file says that only builds are left, or says nothing it can trust.
 * The run cases drive `runTask` with no injected spawn: a program named `claude`, first on PATH, plays the worker, so the
 * production worker watch, step boundary and pre-open gate signal are the ones that read the file.
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { recycleWaitAdmission } from "#src/lib/daemon.js";
import { requestPause } from "#src/lib/fleet-control.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { GATE_STOPPED_EARLY, type PreopenGateResult } from "#src/lib/preopen-gate.js";
import * as recycleYield from "#src/lib/recycle-yield.js";
import { withLiveSpawnAllowed } from "#src/lib/spawn-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ciGateState, waitForCiGreen } from "#test/helpers/run-task-test.js";
import { runUntilPush } from "#test/helpers/run-until-push.js";

const REASON = "container recycle (deploy/recycle-container.sh)";
const STAY = "recycle-builds-stay.json";
const NOW = Date.parse("2026-12-25T22:40:19.000Z");
const PAUSE = { reason: REASON, requestedAt: "2026-12-25T22:40:19.000Z", pid: 4711, phase: "waiting" };
const WAITS = { requestedAt: PAUSE.requestedAt, pid: PAUSE.pid, until: NOW / 1000 + 30 };
/** Longer than one poll of the worker watch and of the gate's signal (5 s each), so work left alone was really looked at. */
const PAST_ONE_POLL_MS = 6_000;

const put = (root: string, name: string, value: unknown) => {
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", name), typeof value === "string" ? value : JSON.stringify(value));
};

test("a build keeps working only while the recycle's file is readable, current and names the recycle that paused it", (t) => {
  const { dir } = ownedFixtureDir(t, "recycle-builds-stay-reader-");
  const at = (pause: unknown, stay?: unknown, nowMs = NOW) => {
    rmSync(join(dir, "state"), { recursive: true, force: true });
    put(dir, "PAUSE", pause);
    if (stay !== undefined) put(dir, STAY, stay);
    return recycleYield.recycleStepAsideDetail(dir, undefined, fixedClock(nowMs)) === undefined ? "works on" : "steps aside";
  };
  assert.equal(at(PAUSE, WAITS), "works on");
  assert.equal(at(PAUSE), "steps aside", "no file");
  for (const [why, stay] of Object.entries({
    garbage: "{\"requestedAt\":", null: "null", "another recycle's time": { ...WAITS, requestedAt: "2026-12-25T21:00:00.000Z" },
    "another recycle's pid": { ...WAITS, pid: 4712 }, "no end": { ...WAITS, until: undefined }, "an end that is no number": { ...WAITS, until: "9999999999" },
  })) assert.equal(at(PAUSE, stay), "steps aside", why);
  assert.equal(at(PAUSE, WAITS, WAITS.until * 1000 - 1), "works on");
  assert.equal(at(PAUSE, WAITS, WAITS.until * 1000), "steps aside", "its time is over");
  assert.equal(at({ ...PAUSE, phase: "handover" }, WAITS), "steps aside", "no script is behind a handed-over PAUSE");
  assert.equal(at({ ...PAUSE, phase: "stopping" }, WAITS), "steps aside");
  assert.equal(at({ ...PAUSE, pid: undefined }, { ...WAITS, pid: undefined }), "steps aside", "two absent pids are not the same recycle");
  assert.equal(at({ ...PAUSE, reason: "holding for an incident" }, WAITS), "works on", "an operator's PAUSE never asked builds to step aside");
  assert.match(String((at(PAUSE), recycleYield.recycleStepAsideDetail(dir))), /container recycle/, "and the detail is the PAUSE's own");
});

test("a build that was handed the recycle's answer asks the file too, and only when there is something to step aside for", (t) => {
  const { dir } = ownedFixtureDir(t, "recycle-builds-stay-seam-");
  const detail = `PAUSE requested: ${REASON}`;
  assert.equal(recycleYield.recycleStepAsideDetail(dir, () => detail), detail, "an injected answer with no PAUSE on disk stands");
  assert.equal(recycleYield.recycleStepAsideDetail(dir, () => undefined), undefined);
  put(dir, "PAUSE", PAUSE);
  put(dir, STAY, { ...WAITS, until: Date.now() / 1000 + 600 });
  assert.equal(recycleYield.recycleStepAsideDetail(dir, () => detail), undefined);
});

const bin = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-builds-stay-bin-`));
after(() => rmSync(bin, { recursive: true, force: true }));
// The stand-in for the Claude CLI. Its build turn starts the recycle, with the file in force, and works past one poll. With
// `leave-builds` in the run's root it then takes the file away and works on until it is stopped.
writeFileSync(join(bin, "claude"), `#!${process.execPath}
const { existsSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
if (process.argv.includes("--version")) { console.log("2.1.0 (Claude Code)"); process.exit(0); }
const say = (message) => process.stdout.write(JSON.stringify({ session_id: "fixture", uuid: "fixture", ...message }) + "\\n");
const answer = (text) => {
  say({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text }] } });
  say({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0, num_turns: 1, usage: {} });
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    say({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    if (!JSON.stringify(message.message.content).includes("COMMIT_MESSAGE")) return answer("RECON REPORT\\nOBSERVED: fixture\\n");
    mkdirSync("src", { recursive: true });
    writeFileSync("src/D.ts", "export const value = 1;\\n");
    writeFileSync("../../state/${STAY}", ${JSON.stringify(JSON.stringify({ ...WAITS, until: 9_999_999_999 }))});
    writeFileSync("../../state/PAUSE", ${JSON.stringify(JSON.stringify(PAUSE))});
    setTimeout(() => {
      if (!existsSync("../../leave-builds")) return answer("REPORT\\nCOMMIT_MESSAGE: feat(d): add the value\\n");
      rmSync("../../state/${STAY}");
      writeFileSync("../../builds-left", String(Date.now()));
      setTimeout(() => answer("REPORT\\nCOMMIT_MESSAGE: feat(d): add the value\\n"), 60_000);
    }, ${PAST_ONE_POLL_MS});
  }
});
`, { mode: 0o755 });

type Gate = (input: { root: string; signal: AbortSignal | undefined }) => Promise<PreopenGateResult>;

/** One implement run of task D, from its first worker to its end. */
async function build(t: TestContext, gate: Gate, prepare: (root: string) => void = () => {}) {
  // A worker's home may not sit inside a git work tree, so the run's root is a plain folder.
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-builds-stay-`));
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const install = gitRepo({ scope: t });
  install.addRemote("origin", "https://github.com/acme/remudero.git");
  cpSync(join(REPO_ROOT, "settings"), join(install.dir, "settings"), { recursive: true });
  const repo = gitRepo({ cloneFrom: origin.dir, scope: t });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root, "repos"));
  renameSync(repo.dir, join(root, "repos", "remudero"));
  put(root, "ledger.ndjson", "");
  writeFileSync(join(root, "tasks.yaml"), "- id: D\n  title: recycle fixture\n  repo: remudero\n  type: implement\n  verify: auto\n" +
    "  risk: medium\n  origin: test\n  status: queued\n  files: [src/D.ts]\n");
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }));
  mkdirSync(join(install.dir, "hooks"));
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, RMD_HARNESS_HOOKS_DIR: join(install.dir, "hooks") };
  const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  prepare(root);
  let gates = 0;
  const outcome = await withLiveWritesAllowed(() => withLiveSpawnAllowed(() => runUntilPush("D", {
    // The daemon hands every run this reader, so the file is asked beside it too.
    externalWaitRecycle: () => recycleYield.recyclePauseDetail(root),
    preopenGate: (_path: string, signal: AbortSignal | undefined) => { gates += 1; return gate({ root, signal }); },
  }, { root, installRoot: install.dir, claudeBin: join(bin, "claude") })));
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { root, verdict: outcome.verdict, gates, rows, last: rows.filter((row) => row.step === "verdict").at(-1),
    yields: rows.filter((row) => row.step === "worker.recycle_yield").map((row) => Date.parse(String(row.ts))) };
}

test("a build's worker, step boundary and pre-open gate go on while the recycle waits for a fix round, and the gate stops once only builds are left", async (t) => {
  let stoppedEarly: boolean | undefined;
  const h = await build(t, async ({ root, signal }) => {
    await sleep(PAST_ONE_POLL_MS);
    stoppedEarly = signal?.aborted;
    const stay = readFileSync(join(root, "state", STAY));
    rmSync(join(root, "state", STAY));
    await new Promise<void>((resolve) => signal?.aborted ? resolve() : signal?.addEventListener("abort", () => resolve(), { once: true }));
    // A slow recycle may renew its file while the gate stops. A stopped gate measured nothing, so the build hands off all the same.
    writeFileSync(join(root, "state", STAY), stay);
    return { kind: "unmeasured", reason: GATE_STOPPED_EARLY, durationMs: 1 };
  });
  assert.deepEqual(h.yields, [], "the worker finished its round");
  assert.equal(h.gates, 1, "the build went on to its gate");
  assert.equal(stoppedEarly, false, "and its gate ran past a poll");
  assert.equal(h.verdict, "handed_off");
  assert.deepEqual([h.last?.reason, h.last?.resume_phase], ["freshness_yield", "preopen"]);
});

test("a build's worker steps aside once the recycle waits only for builds", async (t) => {
  const h = await build(t, async () => assert.fail("a round that was ended has no gate"), (root) => writeFileSync(join(root, "leave-builds"), ""));
  assert.equal(h.yields.length, 1);
  assert.ok(h.yields[0]! >= Number(readFileSync(join(h.root, "builds-left"), "utf8")), "its round was left alone until the file went");
  assert.equal(h.verdict, "handed_off");
});

test("a run that only waits for CI hands off at once while the recycle still waits for a fix round", async (t) => {
  const { dir } = ownedFixtureDir(t, "recycle-builds-stay-ci-");
  put(dir, "PAUSE", PAUSE);
  put(dir, STAY, { ...WAITS, until: Date.now() / 1000 + 600 });
  const steps: string[] = [];
  const outcome = await waitForCiGreen("https://github.com/acme/remudero/pull/1", (step) => steps.push(step), 0, {
    readJson: async (args) => {
      const request = args.join(" ");
      if (request.includes("/pulls/1")) return { number: 1, state: "open", merged: false, merged_at: null, head: { sha: "c".repeat(40) } };
      return request.includes("/check-runs") ? { check_runs: [{ name: "ci", status: "in_progress" }] } : { statuses: [] };
    },
    sleep: async () => {}, requiredContexts: () => ["ci"], externalWaitFreshness: () => undefined,
    externalWaitRecycle: () => recycleYield.recyclePauseDetail(dir),
  });
  assert.equal(ciGateState(outcome), "freshness_handoff");
  assert.ok(steps.includes("run.freshness_handoff"));
});

test("a recycle that waits for a fix round lets in the reviews it let in when builds stepped aside", (t) => {
  const { dir } = ownedFixtureDir(t, "recycle-builds-stay-admission-");
  const locks: Record<string, string> = { "fix-branch--acme--remudero--run-W1-T1-1": "daemon-1:fix-claim:77:1", "W1-T2": "run-W1-T2-1" };
  const ages: Record<string, number> = { "W1-T2": 2_900 };
  mkdirSync(join(dir, "state", "inflight"), { recursive: true });
  for (const [name, runId] of Object.entries(locks)) {
    put(join(dir), join("inflight", `${name}.lock`), { run_id: runId, startedAt: fixedClock(NOW - (ages[name] ?? 60) * 1000).iso() });
  }
  put(dir, "PAUSE", PAUSE);
  const rows: Array<Record<string, unknown>> = [];
  const admits = () => recycleWaitAdmission({
    ledgerLines: [1_800, 2_400, 3_000].map((s, i) => JSON.stringify({ ts: fixedClock(NOW - 86_400_000).iso(), run_id: `old-${i}`, step: "implement.done", worker_duration_ms: s * 1000 })),
    stateDir: join(dir, "state"), lengthsMs: { review: 900_000 }, nowMs: () => NOW, paused: () => `PAUSE requested: ${REASON}`,
  }, (_step, extra = {}) => rows.push(extra))("review", "light");
  assert.equal(admits(), false, "a build about to end is what this wait waits for");
  put(dir, STAY, WAITS);
  assert.equal(admits(), true, "a build that keeps working says nothing about when the fix round ends");
  assert.deepEqual(rows.map((row) => row.runs_in_flight), [2, 1], "the fix round itself still counts");
  rmSync(join(dir, "state", "inflight", "fix-branch--acme--remudero--run-W1-T1-1.lock"));
  assert.equal(admits(), false, "with no fix round left, no further review is let in");
  requestPause(dir, "holding for an incident");
  assert.equal(admits(), false, "an operator's PAUSE has no recycle file, so builds count as before");
});
