/**
 * The install checkout's dependencies follow its lockfile. The watchdog fast-forwards <state>/daemon-install, and the
 * fleet cron rows and the Field Trials refresh run code from it, but nothing installed there: on 2026-12-08 its
 * node_modules dated from 2026-11-19 under a lockfile that had moved. The launcher cases run the REAL rendered
 * install_checkout_deps with a stub `node` and an `rmd` stub that record each argv; the script cases call its main().
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { REFUSAL_ESCALATE_AT } from "#src/lib/deployer.js";
import { hashInstallInputs, installHashMarkerPath } from "#src/lib/install-hash.js";
import {
  hostAlertCommandResult,
  isLauncherAlertCondition,
  launcherAlertEscalation,
  launcherAlertPath,
  type LauncherAlertVerdict,
} from "#src/lib/launcher-host-alerts.js";
import { StagedInstallFailedError } from "#src/lib/staged-install.js";
import { main } from "#scripts/install-checkout-refresh.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const T0 = Date.parse("2026-12-08T16:00:00Z");
const TICK = 5 * 60_000;
const INSTANCE = "remudero-daemon";
const CONDITION = "install-checkout-deps-stale";
const meta = (nowMs: number) => ({ host: "fleet-host", clock: fixedClock(nowMs) });

const RECORD = `{ for a in "$@"; do printf '%s\\n' "$a"; done; printf '%s\\n' "--cwd=$PWD" '--END--'; } >> "$RMD_STUB_CALLS"`;
const RMD_STUB = `#!/usr/bin/env bash\n${RECORD}\n[ "$1" = host-alert ] && echo '{"stub":true}'\nexit 0\n`;
// The stub node stands in for the refresher: it prints a row, writes the marker on rc 0, and exits with the rigged rc.
const NODE_STUB = `#!/usr/bin/env bash
${RECORD}
rc=$(cat "$NODE_STUB_RC" 2>/dev/null || echo 0)
if [ "$rc" = 0 ]; then mkdir -p "$CHECKOUT/node_modules"; cat "$NODE_STUB_HASH" > "$CHECKOUT/node_modules/.rmd-install-hash"; echo '{"step":"install_checkout.refresh","outcome":"refreshed"}'
else echo 'npm ci: ETIMEDOUT registry.npmjs.org'; fi
exit "$rc"
`;

interface Rig { root: string; stateDir: string; checkout: string; code: string; callLog: string; fns: string; env: NodeJS.ProcessEnv }

function rig(t: TestContext): Rig {
  const root = mkdtempSync(join(tmpdir(), "rmd-install-checkout-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state-root");
  const checkout = join(stateDir, "daemon-install");
  const code = join(stateDir, "remudero");
  const stub = join(root, "stubbin");
  for (const d of [join(stateDir, "state"), join(code, "bin"), join(code, "scripts"), join(code, "node_modules", ".bin"), checkout, stub]) mkdirSync(d, { recursive: true });
  const exe = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
  exe(join(code, "bin", "rmd"), RMD_STUB);
  exe(join(code, "node_modules", ".bin", "tsx"), "#!/bin/sh\n");
  writeFileSync(join(code, "scripts", "install-checkout-refresh.mjs"), "");
  exe(join(stub, "node"), NODE_STUB);
  writeFileSync(join(checkout, "package.json"), '{"name":"rig","version":"1.0.0"}\n');
  writeFileSync(join(checkout, "package-lock.json"), '{"name":"rig","lockfileVersion":3,"packages":{"":{"name":"rig"}}}\n');
  writeFileSync(join(root, "hash"), hashInstallInputs(checkout));
  const launcher = join(root, "rmd-relaunch.sh");
  const renderEnv: NodeJS.ProcessEnv = {
    ...process.env,
    RMD_STATE_DIR: stateDir,
    RMD_UNIT_DIR: join(root, "systemd"),
    RMD_BIN_DIR: join(root, "bin"),
    RMD_LAUNCHER_PATH: launcher,
    RMD_REVIVAL_LOG: join(root, "revivals.log"),
    RMD_NODE_MAX_OLD_SPACE_MB: "8192",
    RMD_CASH_SECRET_DIR: join(root, "no-secrets"),
    RMD_NODESOURCE_PATH: join(root, "no-nodesource.sources"),
  };
  const install = spawnSync("bash", [join(REPO_ROOT, "deploy", "install-host-units.sh"), "--install"], { encoding: "utf8", env: renderEnv, cwd: REPO_ROOT });
  assert.equal(install.status, 0, install.stderr);
  const text = readFileSync(launcher, "utf8");
  const fns = ["host_alert", "host_alert_raise", "host_alert_clear", "install_checkout_deps"].map((name) => {
    const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m").exec(text) ?? new RegExp(`^${name}\\(\\) \\{.*\\}$`, "m").exec(text);
    assert.ok(body, `the rendered launcher defines ${name}`);
    return body[0];
  }).join("\n");
  assert.match(text, /^ {2}\[ "\$BOOT" -eq 0 \] && host_node_alert\n {2}\[ "\$BOOT" -eq 0 \] && install_checkout_deps$/m,
    "the tick asks right after the units converge and the node check");
  const callLog = join(root, "calls");
  const env: NodeJS.ProcessEnv = {
    ...process.env, STATE_DIR: stateDir, CHECKOUT: checkout, HOST_ALERT_INSTANCE: INSTANCE, DAEMON_CODE: code,
    RMD_STUB_CALLS: callLog, NODE_STUB_RC: join(root, "rc"), NODE_STUB_HASH: join(root, "hash"),
    PATH: `${stub}:${process.env.PATH ?? ""}`,
  };
  return { root, stateDir, checkout, code, callLog, fns, env };
}

function tick(r: Rig, rc = 0) {
  writeFileSync(join(r.root, "rc"), String(rc));
  const res = spawnSync("bash", ["-c", `set -euo pipefail\ndaemon_code_resolve() { :; }\n${r.fns}\ninstall_checkout_deps`], { encoding: "utf8", env: r.env });
  assert.equal(res.status, 0, res.stderr);
  return res;
}

function calls(r: Rig): string[][] {
  if (!existsSync(r.callLog)) return [];
  return readFileSync(r.callLog, "utf8").split("--END--\n").filter(Boolean).map((c) => c.replace(/\n$/, "").split("\n"));
}

const flag = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

function apply(argv: string[], nowMs: number): LauncherAlertVerdict {
  const out = hostAlertCommandResult(
    { stateRoot: flag(argv, "--state-root"), instance: flag(argv, "--instance"), condition: flag(argv, "--condition"), message: flag(argv, "--raise"), clear: argv.includes("--clear") },
    meta(nowMs),
  );
  assert.equal(typeof out, "object", String(out));
  return out as LauncherAlertVerdict;
}

test("install-checkout-deps-stale is a host alert condition that escalates once it persists and clears on recovery", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-install-checkout-deps-verb-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok(isLauncherAlertCondition(CONDITION));
  const input = { stateRoot: dir, instance: INSTANCE, condition: CONDITION, message: "staged install in /x failed (rc=1): npm ci: ETIMEDOUT", clear: false };
  let v: LauncherAlertVerdict | string = "";
  for (let i = 1; i <= REFUSAL_ESCALATE_AT; i += 1) v = hostAlertCommandResult(input, meta(T0 + i * TICK));
  assert.equal((v as LauncherAlertVerdict).tier, "escalated");
  const e = launcherAlertEscalation(JSON.parse(readFileSync(launcherAlertPath(dir, INSTANCE, CONDITION), "utf8")));
  assert.match(e.summary, /install checkout .* runs dependencies its lockfile no longer names/);
  assert.match(e.detail, /First refusal: staged install in \/x failed/);
  const cleared = hostAlertCommandResult({ ...input, message: undefined, clear: true }, meta(T0 + 9 * TICK));
  assert.equal((cleared as LauncherAlertVerdict).tier, "cleared");
});

test("the launcher's shell hash is hashInstallInputs's, so a current install checkout spawns no node and no rmd", (t) => {
  const r = rig(t);
  mkdirSync(join(r.checkout, "node_modules"), { recursive: true });
  writeFileSync(installHashMarkerPath(r.checkout), hashInstallInputs(r.checkout));
  const res = tick(r);
  assert.equal(calls(r).length, 0, res.stdout);
  assert.equal(res.stdout, "");
});

test("a stale install checkout runs the refresher from the daemon's tree; a failure raises the alert and a later success clears it", (t) => {
  const r = rig(t);
  const stateDir = join(r.stateDir, "state");
  mkdirSync(join(r.checkout, "node_modules"), { recursive: true });
  writeFileSync(installHashMarkerPath(r.checkout), "stale-hash-from-2026-11-19");

  const failed = tick(r, 1);
  assert.match(failed.stderr, /rmd-relaunch: install deps -- staged install in .*daemon-install failed \(rc=1\); the old tree keeps serving: npm ci: ETIMEDOUT/);
  const [refresh, raised, ...rest] = calls(r);
  assert.equal(rest.length, 0);
  assert.deepEqual(refresh!.slice(0, 4), ["--import", "tsx", "scripts/install-checkout-refresh.mjs", "--repo"]);
  assert.equal(flag(refresh!, "--repo"), r.checkout);
  assert.ok(refresh!.includes(`--cwd=${r.code}`), "runs from the daemon's own tree, whose tsx is fresh");
  assert.equal(raised![0], "host-alert");
  assert.equal(flag(raised!, "--condition"), CONDITION);
  assert.match(flag(raised!, "--raise")!, /^staged install in .*daemon-install failed \(rc=1\): npm ci: ETIMEDOUT/);
  assert.equal(apply(raised!, T0).condition, CONDITION);
  assert.ok(existsSync(launcherAlertPath(stateDir, INSTANCE, CONDITION)), "the run is open");

  const ok = tick(r, 0);
  assert.match(ok.stdout, /rmd-relaunch: install deps -- \{"step":"install_checkout\.refresh","outcome":"refreshed"\}/);
  const after = calls(r);
  assert.equal(after.length, 4, "one refresh and one clear");
  assert.equal(after[2]![2], "scripts/install-checkout-refresh.mjs");
  assert.deepEqual([after[3]![0], flag(after[3]!, "--condition"), after[3]!.includes("--clear")], ["host-alert", CONDITION, true]);
  assert.equal(apply(after[3]!, T0 + TICK).tier, "cleared");

  tick(r, 0);
  assert.equal(calls(r).length, 4, "the refreshed marker matches, so the next tick spawns nothing");
});

test("a daemon tree without the refresher yet, or a symlinked node_modules, is left alone without an alert", (t) => {
  const r = rig(t);
  rmSync(join(r.code, "scripts", "install-checkout-refresh.mjs"));
  const res = tick(r);
  assert.match(res.stdout, /install deps -- .* is stale \(no marker vs [0-9a-f]{64}\), but .* has no refresher yet/);
  assert.equal(calls(r).length, 0);

  const shared = join(r.root, "shared-node-modules");
  mkdirSync(shared);
  spawnSync("ln", ["-s", shared, join(r.checkout, "node_modules")]);
  writeFileSync(join(r.code, "scripts", "install-checkout-refresh.mjs"), "");
  const linked = tick(r);
  assert.equal(linked.stdout, "");
  assert.equal(calls(r).length, 0);
});

test("the refresher prints one row per step and exits by outcome", () => {
  const run = (argv: string[], install?: (repo: string, deps: { log: (step: string, extra?: Record<string, unknown>) => void }) => string) => {
    const out: string[] = [];
    const status = main(argv, (line: string) => out.push(line), install ? { install } : {});
    return { status, rows: out.map((l) => (l.startsWith("{") ? JSON.parse(l) : l)) };
  };
  const repo = mkdtempSync(join(tmpdir(), "rmd-install-checkout-refresh-"));
  try {
    const refreshed = run(["--repo", repo], (dir, deps) => { deps.log("managed_checkout.install_refreshed", { repo: dir }); return "refreshed"; });
    assert.equal(refreshed.status, 0);
    assert.deepEqual(refreshed.rows.map((row) => [row.step, row.outcome]), [["managed_checkout.install_refreshed", undefined], ["install_checkout.refresh", "refreshed"]]);
    assert.equal(refreshed.rows[1].hash, hashInstallInputs(repo));

    const failed = run(["--repo", repo], () => { throw new StagedInstallFailedError({ repoDir: repo, hash: "abc", error: "npm ci\n  ETIMEDOUT" }); });
    assert.equal(failed.status, 1);
    assert.deepEqual([failed.rows[0].outcome, failed.rows[0].reason], ["failed", "npm ci ETIMEDOUT"]);
    const thrown = run(["--repo", repo], () => { throw new Error("EACCES"); });
    assert.deepEqual([thrown.status, thrown.rows[0].reason], [1, "EACCES"]);

    assert.equal(run([]).status, 2);
    assert.match(run([]).rows[0].reason, /--repo is required/);
    assert.equal(run(["--nope"]).status, 2);
    assert.match(run(["--help"]).rows[0], /^usage: node --import tsx scripts\/install-checkout-refresh\.mjs/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the refresher's default is the real staged install: an offline workspace checkout gets its tree and marker", () => {
  const repo = mkdtempSync(join(tmpdir(), "rmd-install-checkout-real-"));
  try {
    // One local workspace, so npm ci builds a node_modules with no registry access.
    mkdirSync(join(repo, "packages", "a"), { recursive: true });
    writeFileSync(join(repo, "packages", "a", "package.json"), '{"name":"a","version":"1.0.0"}\n');
    writeFileSync(join(repo, "package.json"), '{"name":"rig","version":"1.0.0","workspaces":["packages/*"]}\n');
    writeFileSync(join(repo, "package-lock.json"), JSON.stringify({
      name: "rig", version: "1.0.0", lockfileVersion: 3, requires: true,
      packages: { "": { name: "rig", version: "1.0.0", workspaces: ["packages/*"] }, "node_modules/a": { resolved: "packages/a", link: true }, "packages/a": { version: "1.0.0" } },
    }, null, 2) + "\n");
    const out: string[] = [];
    const status = main(["--repo", repo], (line: string) => out.push(line));
    assert.equal(status, 0, out.join("\n"));
    assert.equal(JSON.parse(out.at(-1)!).outcome, "refreshed");
    assert.equal(readFileSync(installHashMarkerPath(repo), "utf8"), hashInstallInputs(repo));
    assert.ok(existsSync(join(repo, "node_modules", "a", "package.json")), "the swapped tree resolves the workspace");
    out.length = 0;
    assert.equal(main(["--repo", repo], (line: string) => out.push(line)), 0);
    assert.equal(JSON.parse(out.at(-1)!).outcome, "noop");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
