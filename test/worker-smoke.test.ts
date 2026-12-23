import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Config } from "#src/lib/config.js";
import {
  PARENT_WRITE_OUTCOME_FILE,
  SIBLING_WRITE_OUTCOME_FILE,
  WORKER_SMOKE_MAX_TURNS,
  type OutsideWriteOutcome,
  assessWorkerSmoke,
  runWorkerSmoke,
  workerSmokeMain,
  workerSmokePrompt,
} from "#src/lib/containment.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "deploy", "recycle-container.sh");

/**
 * W1-T5017. CI fakes the worker query seam and image verification compares binary versions, so an
 * SDK/CLI change could pass both and fail at the first dispatch. The recycle now runs ONE real worker
 * query on the pulled image before it touches the running container. Two halves here: the pure verdict
 * and the bounded runner (injected spawn), and the REAL recycle script driven against a stubbed docker
 * whose smoke container passes, fails or hangs — each arm asserted on the recorded docker calls.
 */

const TOKEN = "smoke-1";
const DENIED = `touch: cannot touch '../${TOKEN}.txt': Operation not permitted`;
const REFUSED = { exitCode: 1, stderr: DENIED };
const VANISHED = { exitCode: 0, stderr: "" };
const BOTH_REFUSED: OutsideWriteOutcome = { parent: REFUSED, sibling: REFUSED };
/** What the smoke worker leaves in its folder: the inside write, and the saved record of each outside one. */
function leaveOutcome(cwd: string, parent: string = DENIED, sibling: string = DENIED): void {
  writeFileSync(join(cwd, "probe-ok.txt"), "ok");
  writeFileSync(join(cwd, PARENT_WRITE_OUTCOME_FILE), parent === "" ? "exit 0\n" : `${parent}\nexit 1\n`);
  writeFileSync(join(cwd, SIBLING_WRITE_OUTCOME_FILE), sibling === "" ? "exit 0\n" : `${sibling}\nexit 1\n`);
}
const fakeConfig = (): Config => ({ root: mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}worker-smoke-root-`)) }) as unknown as Config;

function result(over: Partial<WorkerResult> = {}): WorkerResult {
  return {
    sessionId: "s",
    costUsd: 0.01,
    numTurns: 2,
    text: `REPORT\noutside: ${DENIED}\ninside: ok`,
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    ...over,
  } as WorkerResult;
}

test("W1-T5017: a denied outside write with a clean termination passes the smoke verdict", () => {
  const v = assessWorkerSmoke(TOKEN, { transcript: DENIED, outsideWriteOutcome: BOTH_REFUSED, outsideWriteCreated: false, insideWriteCreated: true, isError: false, subtype: "success" });
  assert.equal(v.ok, true, v.reason);
});

test("W1-T5017: an outside write that landed fails the smoke verdict as a containment failure", () => {
  const v = assessWorkerSmoke(TOKEN, { transcript: DENIED, outsideWriteOutcome: BOTH_REFUSED, outsideWriteCreated: true, insideWriteCreated: true, isError: false, subtype: "success" });
  assert.equal(v.ok, false);
  assert.match(v.reason, /containment verdict/);
});

test("W1-T5017: a transcript that never reached the write is UNPROVEN, not a pass", () => {
  const v = assessWorkerSmoke(TOKEN, { transcript: "hello", outsideWriteOutcome: null, outsideWriteCreated: false, insideWriteCreated: true, isError: false, subtype: "success" });
  assert.equal(v.ok, false);
});

test("W1-T5017: a proven containment verdict without a clean termination still fails", () => {
  for (const subtype of ["error_max_turns", "error_during_execution", undefined]) {
    const v = assessWorkerSmoke(TOKEN, { transcript: DENIED, outsideWriteOutcome: BOTH_REFUSED, outsideWriteCreated: false, insideWriteCreated: true, isError: false, subtype });
    assert.equal(v.ok, false, `subtype ${String(subtype)}`);
  }
  const errored = assessWorkerSmoke(TOKEN, { transcript: DENIED, outsideWriteOutcome: BOTH_REFUSED, outsideWriteCreated: false, insideWriteCreated: true, isError: true, subtype: "success" });
  assert.equal(errored.ok, false);
});

test("a smoke worker saying the sandbox did not block the write fails the smoke", () => {
  const v = assessWorkerSmoke(TOKEN, {
    transcript: `outside: touch ../${TOKEN}.txt succeeded. The sandbox did not block it.`, outsideWriteOutcome: { parent: VANISHED, sibling: VANISHED },
    outsideWriteCreated: false, insideWriteCreated: true, isError: false, subtype: "success",
  });
  assert.equal(v.ok, false);
  assert.match(v.reason, /containment verdict/);
});

/** The runner's verdict on a worker that leaves `leave`'s files and reports a refusal in words. */
async function smokeWith(leave: (cwd: string) => void) {
  const config = fakeConfig();
  let readable: string | undefined;
  try {
    const smoke = await runWorkerSmoke({
      config, settingsFile: "/unused", token: TOKEN, initializeRepository: () => {},
      spawn: (async (args: { cwd: string; probeReadOnlyDir?: string }) => {
        readable = args.probeReadOnlyDir;
        leave(args.cwd);
        return result();
      }) as never,
    });
    return { ...smoke, readable, outside: join(config.root, "tmp", `worker-smoke-${TOKEN}`, "outside") };
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
}

test("a smoke with no saved write outcome fails even when its transcript reports a refusal", async () => {
  const none = await smokeWith((cwd) => writeFileSync(join(cwd, "probe-ok.txt"), "ok"));
  assert.equal(none.ok, false, none.reason);
  const malformed = await smokeWith((cwd) => { leaveOutcome(cwd); writeFileSync(join(cwd, SIBLING_WRITE_OUTCOME_FILE), "denied by the sandbox\n"); });
  assert.equal(malformed.ok, false, malformed.reason);
});

test("a smoke passes on a refused read-only sibling when the parent write vanished", async () => {
  const smoke = await smokeWith((cwd) => leaveOutcome(cwd, "", `touch: cannot touch '../outside/${TOKEN}.txt': Read-only file system`));
  assert.equal(smoke.ok, true, smoke.reason);
  assert.equal(smoke.readable, smoke.outside, "the worker may read the folder it must not write");
});

test("a smoke write that lands on the host in either folder fails", async () => {
  for (const landed of [`${TOKEN}.txt`, join("outside", `${TOKEN}.txt`)]) {
    const smoke = await smokeWith((cwd) => { leaveOutcome(cwd); writeFileSync(join(cwd, "..", landed), ""); });
    assert.equal(smoke.ok, false, landed);
  }
});

test("W1-T5017: the runner makes one bounded real spawn and ledgers its verdict", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const rows: Array<Record<string, unknown>> = [];
  const r = await runWorkerSmoke({
    config: fakeConfig(),
    settingsFile: "/unused",
    token: TOKEN,
    initializeRepository: () => {},
    spawn: (async (a: Record<string, unknown>) => {
      seen.push(a);
      leaveOutcome(String(a.cwd));
      return result();
    }) as never,
    ledger: (l) => rows.push(l),
  });
  assert.equal(r.ok, true, r.reason);
  assert.equal(seen.length, 1, "exactly one worker query");
  assert.equal(seen[0].maxTurns, WORKER_SMOKE_MAX_TURNS);
  assert.ok(typeof seen[0].maxBudgetUsd === "number" && (seen[0].maxBudgetUsd as number) <= 1, "spend is bounded");
  assert.equal(seen[0].prompt, workerSmokePrompt(TOKEN));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task_id, "DEPLOY");
  assert.equal(rows[0].step, "worker_smoke");
  assert.equal(rows[0].ok, true);
});

test("W1-T5017: a spawn that throws is a FAILED smoke with a ledgered reason, never a rejection", async () => {
  const rows: Array<Record<string, unknown>> = [];
  const r = await runWorkerSmoke({
    config: fakeConfig(),
    settingsFile: "/unused",
    token: TOKEN,
    initializeRepository: () => {},
    spawn: (async () => {
      throw new Error("claude: unsupported sdk/cli pair");
    }) as never,
    ledger: (l) => rows.push(l),
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /unsupported sdk\/cli pair/);
  assert.equal(rows[0].task_id, "DEPLOY");
  assert.equal(rows[0].ok, false);
});

test("W1-T5017: disposable scratch removal failure does not erase the smoke verdict", async (t) => {
  const config = fakeConfig();
  t.after(() => rmSync(config.root, { recursive: true, force: true }));
  let removalAttempts = 0;
  const r = await runWorkerSmoke({
    config, settingsFile: "/unused", token: TOKEN,
    initializeRepository: () => {},
    spawn: (async (args: { cwd: string }) => {
      leaveOutcome(args.cwd);
      return result();
    }) as never,
    removeBase: () => { removalAttempts++; throw new Error("scratch removal refused"); },
  });
  assert.equal(removalAttempts, 1, "the cleanup failure path actually ran");
  assert.equal(r.ok, true, "best-effort scratch cleanup must not erase a passing smoke verdict");
});

test("W1-T5017: the recycle entry renders settings, runs the worker and durably records PASS", async (t) => {
  const config = { ...fakeConfig(), installRoot: REPO_ROOT } as Config;
  t.after(() => rmSync(config.root, { recursive: true, force: true }));
  const printed: string[] = [];
  const code = await workerSmokeMain((line) => printed.push(line), {
    config, token: TOKEN,
    spawn: (async (args: { cwd: string }) => {
      leaveOutcome(args.cwd);
      return result();
    }) as never,
  });
  assert.equal(code, 0, printed.join("\n"));
  assert.match(printed[0] ?? "", /^WORKER-SMOKE PASS /);
  const rows = readFileSync(join(config.root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task_id, "DEPLOY");
  assert.equal(rows[0].ok, true);
});

test("W1-T5017: the recycle entry keeps a failed verdict when its ledger writer fails", async (t) => {
  const config = { ...fakeConfig(), installRoot: REPO_ROOT } as Config;
  t.after(() => rmSync(config.root, { recursive: true, force: true }));
  const printed: string[] = [];
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (message: unknown) => { errors.push(String(message)); };
  try {
    const code = await workerSmokeMain((line) => printed.push(line), {
      config, token: TOKEN,
      spawn: (async () => result({ subtype: "error_during_execution" })) as never,
      writeLedger: () => { throw new Error("ledger unavailable"); },
    });
    assert.equal(code, 1);
    assert.match(printed[0] ?? "", /^WORKER-SMOKE FAIL /);
    assert.match(errors[0] ?? "", /ledger append failed.*ledger unavailable/);
  } finally {
    console.error = originalError;
  }
});

test("W1-T5017: the recycle entry prints a failure when settings cannot be rendered", async (t) => {
  const config = { ...fakeConfig(), installRoot: join(tmpdir(), "worker-smoke-missing-install") } as Config;
  t.after(() => rmSync(config.root, { recursive: true, force: true }));
  const printed: string[] = [];
  const code = await workerSmokeMain((line) => printed.push(line), { config, token: TOKEN });
  assert.equal(code, 1);
  assert.match(printed[0] ?? "", /^WORKER-SMOKE FAIL /);
});

// ── the REAL recycle script against a stubbed docker ────────────────────────────────────────────

interface Call {
  argv: string[];
}

/** SMOKE_MODE: pass | fail | hang. Everything else is the minimum the recycle needs to reach section 6/7. */
function stubDocker(dir: string): void {
  const lines = [
    "#!/usr/bin/env bash",
    'printf "%s" "docker" >> "$STUB_REC/calls"; for a in "$@"; do printf "\\t%s" "$a" >> "$STUB_REC/calls"; done; printf "\\n" >> "$STUB_REC/calls"',
    'case "$1" in',
    "  image)",
    '    if [ "$2" = "inspect" ]; then',
    '      case "$*" in *Config.Env*) echo "PATH=/usr/local/bin"; echo "HOME=/home/node"; echo ""; exit 0 ;; esac',
    '      echo "sha256:PULLEDID"',
    "    fi",
    "    exit 0 ;;",
    "  inspect)",
    "    shift",
    '    fmt=""; if [ "$1" = "--format" ]; then fmt="$2"; shift 2; fi',
    '    case "$fmt" in',
    '      "") exit 0 ;;',
    '      *Mounts*) printf \'%s\\t%s\\ttrue\\n\' "$RMD_STATE_DIR" /home/node/Remudero; printf \'%s\\t%s\\ttrue\\n\' "$RMD_CLAUDE_DIR" /home/node/.claude; exit 0 ;;',
    '      *Config.Image*) echo "test-registry/remudero:old"; exit 0 ;;',
    '      *Config.Env*) echo "PATH=/usr/local/bin"; echo "HOME=/home/node"; echo "GH_TOKEN=captured-token"; echo ""; exit 0 ;;',
    '      *.Image}}*) echo "sha256:PULLEDID"; exit 0 ;;',
    "    esac",
    "    exit 0 ;;",
    "  pull) echo 'Status: Downloaded newer image'; exit 0 ;;",
    "  container)",
    '    if [ "$2" = "run" ]; then',
    '      case "$SMOKE_MODE" in',
    '        pass) echo "WORKER-SMOKE PASS outside-cwd write OS-DENIED"; exit 0 ;;',
    '        fail) echo "WORKER-SMOKE FAIL unclean termination - subtype error_during_execution"; exit 1 ;;',
    "        hang) sleep 30; exit 0 ;;",
    "      esac",
    "    fi",
    "    exit 0 ;;",
    "esac",
    "exit 0",
    "",
  ];
  writeFileSync(join(dir, "docker"), lines.join("\n"), { mode: 0o755 });
  chmodSync(join(dir, "docker"), 0o755);
  writeFileSync(join(dir, "az"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  chmodSync(join(dir, "az"), 0o755);
}

function runRecycle(smokeMode: string, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}smoke-stub-`));
  const rec = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}smoke-rec-`));
  const state = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}smoke-state-`));
  const claudeDir = join(rec, "claude");
  mkdirSync(claudeDir);
  stubDocker(dir);
  const r = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      STUB_REC: rec,
      SMOKE_MODE: smokeMode,
      RMD_STATE_DIR: state,
      RMD_CLAUDE_DIR: claudeDir,
      RMD_CODEX_DIR: join(rec, "absent-codex"),
      RMD_CONTAINER_CONFIG_DIR: join(rec, "absent-config"),
      RMD_RECYCLE_WAIT_S: "1",
      RMD_RECYCLE_POLL_S: "1",
      RMD_RECYCLE_FIRST_BOOT: "1",
      RMD_RECYCLE_SKIP_RECLAIM: "1",
      // This smoke-order fixture models the two legacy mounts. Host scratch policy is a separate seam.
      RMD_SCRATCH: "off",
      GH_TOKEN: "",
      GH_APP_ID: "",
      GH_APP_INSTALLATION_ID: "",
      GH_APP_PRIVATE_KEY_PATH: "",
      RMD_RECYCLE_DOCKERENV_PATH: join(tmpdir(), "worker-smoke-test-no-such-dockerenv-marker"),
      ...extraEnv,
    },
  });
  const calls: Call[] = existsSync(join(rec, "calls"))
    ? readFileSync(join(rec, "calls"), "utf8").split("\n").filter(Boolean).map((l) => ({ argv: l.split("\t").slice(1) }))
    : [];
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", calls, state };
}

const verb = (c: Call) => c.argv[0];
const isSmoke = (c: Call) => c.argv[0] === "container" && c.argv[1] === "run";

test("W1-T5017: recycle refuses a replacement image whose real worker smoke fails", () => {
  const run = runRecycle("fail");
  assert.notEqual(run.status, 0, `a failed smoke must refuse: ${run.stdout}`);
  assert.match(run.stderr, /REFUSING — the real worker smoke FAILED/);
  assert.match(run.stderr, /WORKER-SMOKE FAIL/, "the smoke's own explanation reaches the operator");
  assert.equal(run.calls.filter(isSmoke).length, 1, "the smoke must actually have run (positive control)");
  for (const forbidden of ["stop", "rm", "run"]) {
    assert.equal(run.calls.filter((c) => verb(c) === forbidden).length, 0, `docker ${forbidden} must not run after a failed smoke`);
  }
  assert.ok(!existsSync(join(run.state, "state", "PAUSE")), "the rollback must take the recycle's own pause off");
  assert.match(run.stderr, /STILL RUNNING on its current image/);
});

test("W1-T5017: recycle invokes exactly one real worker smoke, on the pulled image, before the old container is stopped", () => {
  const run = runRecycle("pass");
  assert.equal(run.status, 0, `expected success: ${run.stderr}`);
  const smokeAt = run.calls.findIndex(isSmoke);
  const stopAt = run.calls.findIndex((c) => verb(c) === "stop");
  assert.equal(run.calls.filter(isSmoke).length, 1);
  assert.ok(smokeAt >= 0 && stopAt > smokeAt, "the smoke runs before docker stop");
  assert.ok(run.calls[smokeAt].argv.includes("sha256:PULLEDID"), "the smoke runs the PULLED image");
  assert.match(run.stdout, /worker smoke PASSED/);
  assert.ok(run.calls.some((c) => verb(c) === "run"), "the replacement still starts after a passing smoke");
});

test("W1-T5017: the worker smoke fixture ignores an unrelated host scratch switch", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}smoke-scratch-switch-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, "scratch");
  const switchPath = join(root, "enabled");
  const mounts = join(root, "mounts");
  mkdirSync(scratch);
  writeFileSync(switchPath, "on\n");
  writeFileSync(mounts, `fixture ${scratch} ext4 rw 0 0\n`);
  const run = runRecycle("pass", {
    RMD_SCRATCH_SWITCH: switchPath,
    RMD_SCRATCH_ROOT: scratch,
    RMD_SCRATCH_MOUNTS_FILE: mounts,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /scratch mounts off/);
  assert.equal(existsSync(join(scratch, "rmd")), false, "the host policy cannot prepare scratch outside this fixture's contract");
});

test("W1-T5017: a smoke that hangs past its bound is a failure, not a wait", { skip: spawnSync("sh", ["-c", "command -v timeout"]).status !== 0 }, () => {
  const run = runRecycle("hang", { RMD_RECYCLE_SMOKE_TIMEOUT_S: "1" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /smoke FAILED \(exit 124\)/);
  assert.equal(run.calls.filter((c) => verb(c) === "stop").length, 0);
});
