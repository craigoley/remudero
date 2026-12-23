/**
 * W1-T17791 — the host launcher keeps the whole verdict, reason included, for every verdict it acts on.
 *
 * On 2026-12-22 the watchdog recycled a live daemon, and the revival log kept only the state and the action, so the cause
 * had to be rebuilt from the ledger. REAL BASH: the installer renders the launcher against a fixture host and one tick runs.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

/** One tick of the rendered launcher on a host whose progress-watchdog prints `verdict`. The recycle script copies the
 *  revival log as it finds it. `running: false` is a host with no daemon container, where the ladder may hold a revive. */
function tick(t: TestContext, verdict: Record<string, unknown>, running = true) {
  const root = ownedFixtureDir(t, "watchdog-verdict-reason").dir;
  const state = join(root, "state-root");
  for (const dir of ["bin", "tmp", "state-root/state/inflight", "state-root/daemon-install/deploy", "state-root/remudero/bin"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const revivals = join(root, "revivals.log");
  const atRecycle = join(root, "revivals-at-recycle.log");
  const verdictFile = join(root, "verdict.json");
  writeFileSync(revivals, "");
  writeFileSync(verdictFile, `${JSON.stringify(verdict)}\n`);
  writeFileSync(join(state, "state/ledger.ndjson"), "{}\n");
  executable(join(state, "daemon-install/deploy/recycle-container.sh"), `cp '${revivals}' '${atRecycle}'`);
  executable(join(state, "remudero/bin/rmd"), [
    '[ "$1" = progress-watchdog ] || exit 0',
    'case " $* " in',
    '  *" --request-restart "*) echo "progress-watchdog: restart in place requested" ;;',
    `  *) cat '${verdictFile}' ;;`,
    "esac",
  ].join("\n"));
  executable(join(root, "bin/docker"), running
    ? 'case "$1" in ps) echo fixture-container ;; inspect) echo 1 ;; esac'
    : 'case "$1" in ps) : ;; run) echo "a held tick started a container" >&2; exit 9 ;; *) exit 1 ;; esac');
  executable(join(root, "bin/findmnt"), "exit 0");
  executable(join(root, "bin/mountpoint"), "exit 0");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("RMD_RECYCLE_") || key === "RMD_SELF_SYNC_DONE") delete env[key];
  Object.assign(env, { PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: join(root, "tmp"), GH_TOKEN: "fixture-token" });
  const launcher = join(root, "launcher.sh");
  const rendered = spawnSync("bash", [join(REPO_ROOT, "deploy/install-host-units.sh"), "--install"], { encoding: "utf8", env: { ...env,
    RMD_STATE_DIR: state, RMD_UNIT_DIR: join(root, "units"), RMD_BIN_DIR: join(root, "unitbin"), RMD_LAUNCHER_PATH: launcher,
    RMD_REVIVAL_LOG: revivals, RMD_NODE_MAX_OLD_SPACE_MB: "8192" } });
  assert.equal(rendered.status, 0, rendered.stderr);
  const ran = spawnSync("bash", [launcher], { encoding: "utf8", timeout: 60_000, env });
  return { output: ran.stdout + ran.stderr, status: ran.status, revivals: readFileSync(revivals, "utf8"),
    atRecycle: existsSync(atRecycle) ? readFileSync(atRecycle, "utf8") : undefined };
}

/** The whole verdicts a revival log holds, parsed back from its lines. */
const verdictsIn = (log: string): unknown[] => log.split("\n").flatMap((line) => {
  const json = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ watchdog-reason (\{.*\})$/.exec(line)?.[1];
  return json === undefined ? [] : [JSON.parse(json) as unknown];
});

const verdictFor = (action: string, state = "STALLED") => ({
  state, action, progressAgeMs: 2_595_011, failedBoots15m: 0,
  restartRequest: { requestedMs: 1_797_900_000_000, answeredByBootMs: null },
  reason: `no progress row for 43 min; the loop's "pulse" is 16 min old (100% of 15), it's ${action}`,
});

test("W1-T17791: a recycle verdict leaves its whole reason in the revival log before the recycle starts", (t) => {
  const verdict = verdictFor("recycle");
  const ran = tick(t, verdict);
  assert.notEqual(ran.atRecycle, undefined, `the recycle ran\n${ran.output}`);
  assert.deepEqual(verdictsIn(ran.atRecycle!), [verdict], "the whole verdict was already there when the recycle started");
  assert.deepEqual(verdictsIn(ran.revivals), [verdict], "and it is written once");
});

test("W1-T17791: every acting verdict leaves its whole reason, and none leaves nothing", (t) => {
  for (const action of ["capture-diagnostics", "restart-in-place"]) {
    const verdict = verdictFor(action);
    const ran = tick(t, verdict);
    assert.deepEqual(verdictsIn(ran.revivals), [verdict], `${action}\n${ran.output}`);
  }
  const hold = verdictFor("hold-revive", "CRASH_LOOP");
  const held = tick(t, hold, false);
  assert.match(held.revivals, / crash-loop-hold /, `the revive was held\n${held.output}`);
  assert.deepEqual(verdictsIn(held.revivals), [hold]);

  const none = tick(t, verdictFor("none", "PROGRESSING"));
  assert.match(none.output, /progress-watchdog -- PROGRESSING action=none/, "the verdict was read");
  assert.doesNotMatch(none.revivals, /watchdog-(?:reason|verdict)/);
});
