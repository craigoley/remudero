/** W1-T19457: the watchdog acts on a deploy-logic lag only after the daemon has passed its own restart limit. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAEMON_HEAD = "0".repeat(39) + "1";
const INSTALLER = join(REPO_ROOT, "deploy/install-host-units.sh");
const nowS = (): number => Math.floor(Date.now() / 1000);
const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A busy daemon at sha 1 that lacks the deploy logic of the install checkout at sha 2, `lagS` seconds into its lag. The longest measured lag is an hour. */
function laggingHost(t: TestContext, opts: { lagS: number; ledger?: string }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}lag-restart-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state-root"), daemon = join(state, "remudero"), install = join(state, "daemon-install"), stubs = join(root, "stubs");
  const recycled = join(root, "recycled"), requested = join(root, "requested"), revivals = join(root, "revivals"), path = join(root, "launcher");
  for (const dir of [stubs, join(daemon, ".git"), join(daemon, "bin"), join(daemon, "src"), join(install, ".git"), join(install, "deploy"),
    join(state, "state", "inflight"), join(state, "worktrees")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(daemon, "src", "run-task.ts"), "export {};\n");
  executable(join(daemon, "bin", "rmd"), `case " $* " in *" --request-restart "*) echo "$*" >> '${requested}'; echo asked ;; esac`);
  const recycle = join(install, "deploy", "recycle-container.sh");
  executable(recycle, `echo ran >> '${recycled}'\nsource "\${SCRIPT_DIR}/scratch-mounts.sh"`);
  executable(join(stubs, "git"), `if [ "$1" = -C ]; then tree="$2"; shift 2; else tree="$PWD"; fi
case "$1" in
  status|fetch|log|show|rev-list) : ;;
  merge-base|merge) exit 1 ;;
  symbolic-ref) echo main ;;
  rev-parse) if [ "$2" = --show-toplevel ]; then echo "$tree"; elif [ "$tree" = '${daemon}' ]; then printf '%040d\\n' 1; else printf '%040d\\n' 2; fi ;;
  diff) case "$*" in *' -- deploy/recycle-container.sh '*) exit 0 ;; *--name-only*) : ;; *) exit 1 ;; esac ;;
  *) exit 2 ;;
esac`);
  executable(join(stubs, "docker"), `case "$1" in
  ps) echo healthy-container ;;
  top) echo "PID COMMAND"; echo '7 node /tools/claude --output-format stream-json' ;;
  inspect) echo unknown ;;
  *) exit 1 ;;
esac`);
  const github = ghShim([{ when: "", exit: 1 }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const rendered = spawnSync("bash", [INSTALLER, "--install"], { encoding: "utf8", env: { ...process.env, RMD_STATE_DIR: state,
    RMD_UNIT_DIR: join(root, "units"), RMD_BIN_DIR: join(root, "bin"), RMD_LAUNCHER_PATH: path, RMD_REVIVAL_LOG: revivals, RMD_NODE_MAX_OLD_SPACE_MB: "8192" } });
  assert.equal(rendered.status, 0, rendered.stderr);
  const mark = join(state, "state", "deploy-logic-lag"), since = nowS() - opts.lagS;
  writeFileSync(mark, `${since} ${DAEMON_HEAD}\n`);
  writeFileSync(`${mark}-history`, `${nowS() - 9000} 3600 ${"7".repeat(40)}\n`);
  if (opts.ledger !== undefined) writeFileSync(join(state, "state", "ledger.ndjson"), opts.ledger);
  return {
    setLag: (lagS: number) => writeFileSync(mark, `${nowS() - lagS} ${DAEMON_HEAD}\n`),
    recycles: () => read(recycled).split("\n").filter(Boolean).length,
    requests: () => read(requested).split("\n").filter(Boolean),
    tick: () => {
      const run = spawnSync("bash", [path], { encoding: "utf8", cwd: root, timeout: 30_000, env: { ...process.env, PATH: `${stubs}:${github.dir}:${process.env.PATH}` } });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      return run.stdout + run.stderr;
    },
  };
}

/** Core's row of 2026-12-27T18:41Z, cut to its lifetime fields. */
const decision = (limitMs: unknown): string =>
  `${JSON.stringify({ ts: "2026-12-27T18:41:00.000Z", step: "daemon.freshness_decision", min_lifetime_ms: 10_800_000, effective_min_lifetime_ms: limitMs, loop: 1 })}\n`;
const LIMIT_MS = 9_050_678.812168453;

test("W1-T19457 criterion 1: inside the daemon's own restart limit the watchdog neither asks for a restart nor recycles", (t) => {
  // The older row's shorter limit is not the one in force.
  const host = laggingHost(t, { lagS: 9_050 + 1_700, ledger: decision(60_000) + decision(LIMIT_MS) + '{"step":"daemon.pulse"}\n' });
  assert.match(host.tick(), /the daemon's own freshness restart has it \(bound: its own restart limit and a recycle gap, 10850s\)/);
  assert.deepEqual([host.requests().length, host.recycles()], [0, 0]);
});

test("W1-T19457 criterion 2: one recycle gap past that limit the watchdog acts as before", (t) => {
  const host = laggingHost(t, { lagS: 9_050 + 1_700, ledger: decision(LIMIT_MS) });
  host.tick();
  assert.deepEqual([host.requests().length, host.recycles()], [0, 0], "just before it, the watchdog still waits");
  host.setLag(9_050 + 1_801);
  assert.match(host.tick(), /restart in place requested, no recycle this tick/);
  assert.deepEqual([host.requests().length, host.recycles()], [1, 0]);
});

test("W1-T19457 criterion 3: with no readable limit the learned bound decides alone, and a shorter limit never lowers it", (t) => {
  for (const [why, ledger] of [["no ledger", undefined], ["no such row", '{"step":"daemon.pulse"}\n'], ["not a number", decision("soon")], ["null", decision(null)],
    ["a shorter limit", decision(600_000)]] as const) {
    const waits = laggingHost(t, { lagS: 3_000, ledger });
    assert.match(waits.tick(), /\(bound: the longest lag one has cleared in, 3600s\)/, why);
    assert.equal(waits.requests().length, 0, why);
    const acts = laggingHost(t, { lagS: 3_700, ledger });
    acts.tick();
    assert.equal(acts.requests().length, 1, why);
  }
});
