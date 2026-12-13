// @source-text-subject: criteria 2 and 3 pin which base URL each src/run-task.ts call site passes (the triage
// client versus the signed answer link) and that the sweep's operator-notes link never reads the new variable;
// a new suite may not import src/run-task.ts, so that wiring is read from the source, beside the behaviour tests.
/**
 * W1-T16747: a recycled daemon reaches Serve by container name over Serve's Docker network.
 *
 * Serve publishes no port and is reached over its user-defined network. A daemon on the default bridge
 * only cannot resolve it, and its escalation triage client used consoleUrl(config), whose default
 * http://localhost:4317 is the daemon container itself, so every feedback_reply failed with "fetch failed".
 *
 * Criteria 1 and 4 drive the REAL deploy/recycle-container.sh through a stub docker on PATH (no Docker
 * daemon). Criterion 2 feeds serveApiUrl the RMD_SERVE_API_URL value that recycle actually launched with.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// A NAMESPACE import, so a tree without serveApiUrl fails the criteria below rather than the load.
import * as config from "#src/lib/config.js";
import { validateConfigShape } from "#src/lib/config-schema.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// One `docker` stub, recording each call as tab-separated argv. `$REC/no-network` makes
// `docker network connect` fail the way a host without Serve's network does; `$REC/previous-env`
// adds lines to the outgoing container's runtime env (a container an earlier recycle launched).
const DOCKER = String.raw`#!/usr/bin/env bash
{ printf '%s' docker; for a in "$@"; do printf '\t%s' "$a"; done; printf '\n'; } >> "$REC/calls"
case "$1" in
  network)
    if [ "$2" = connect ] && [ -f "$REC/no-network" ]; then
      echo "Error response from daemon: network $3 not found" >&2
      exit 1
    fi ;;
  inspect)
    case "$*" in
      *Mounts*) printf '%s\t%s\ttrue\n' "$RMD_STATE_DIR" /home/node/Remudero
               printf '%s\t%s\ttrue\n' "$RMD_CLAUDE_DIR" /home/node/.claude ;;
      *Config.Image*) echo fixture/remudero:old ;;
      *Config.Env*) printf 'PATH=/usr/local/bin\nHOME=/home/node\nGH_TOKEN=fixture-token\n'
                    if [ -f "$REC/previous-env" ]; then cat "$REC/previous-env"; fi ;;
      *Image*) echo sha256:PULLED ;;
    esac ;;
  image)
    if [ "$2" = inspect ]; then
      case "$*" in
        *Config.Env*) printf 'PATH=/usr/local/bin\nHOME=/home/node\n' ;;
        *--format*) echo sha256:PULLED ;;
      esac
    fi ;;
  container)
    if [ "$2" = run ]; then echo "WORKER-SMOKE PASS fixture"; fi ;;
esac
exit 0
`;

interface Recycle { status: number | null; output: string; calls: string[][]; paused: boolean; root: string }

function recycle(t: TestContext, opts: { flags?: Record<string, string>; env?: Record<string, string | undefined> } = {}): Recycle {
  const root = makeTempDir("serve-network-recycle");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const state = join(root, "state-root");
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(bin, "docker"), DOCKER, { mode: 0o755 });
  writeFileSync(join(bin, "az"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(root, "cash-key"), "fixture-key\n", { mode: 0o600 });
  for (const [flag, body] of Object.entries(opts.flags ?? {})) writeFileSync(join(root, flag), body);
  const result = spawnSync("bash", [join(REPO_ROOT, "deploy/recycle-container.sh")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      REC: root,
      RMD_STATE_DIR: state,
      RMD_CLAUDE_DIR: join(root, "claude"),
      RMD_CODEX_DIR: join(root, "absent-codex"),
      RMD_CONTAINER_CONFIG_DIR: join(root, "absent-config"),
      RMD_DAEMON_CONTAINER: "fixture-daemon",
      RMD_RECYCLE_FIRST_BOOT: "1",
      RMD_RECYCLE_SKIP_RECLAIM: "1",
      RMD_RECYCLE_WAIT_S: "1",
      RMD_RECYCLE_POLL_S: "1",
      RMD_RECYCLE_DOCKERENV_PATH: join(root, "absent-dockerenv"),
      RMD_OPENWEIGHT_API_KEY_PATH: join(root, "cash-key"),
      RMD_SCRATCH: "off",
      GH_TOKEN: "fixture-token",
      GH_APP_ID: "",
      GH_APP_INSTALLATION_ID: "",
      GH_APP_PRIVATE_KEY_PATH: "",
      // The runner's own values must not stand in for the recycle's defaults.
      RMD_SERVE_API_URL: undefined,
      RMD_SERVE_DOCKER_NETWORK: undefined,
      RMD_SERVE_CONTAINER: undefined,
      ...opts.env,
    },
  });
  assert.ifError(result.error);
  const calls = readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean).map((line) => line.split("\t"));
  return { status: result.status, output: result.stdout + result.stderr, calls, paused: existsSync(join(state, "state/PAUSE")), root };
}

/** The replacement `docker run -d` (never the `docker container run` smoke). */
function replacementRun(r: Recycle): string[] {
  const runs = r.calls.filter((c) => c[1] === "run" && c.includes("-d"));
  assert.equal(runs.length, 1, `exactly one replacement launch:\n${r.output}`);
  return runs[0]!;
}

/** Every `-e NAME=value` the replacement launch carries for `name`. */
function launchedValues(r: Recycle, name: string): string[] {
  const argv = replacementRun(r);
  return argv.flatMap((a, i) => (argv[i - 1] === "-e" && a.startsWith(`${name}=`) ? [a.slice(name.length + 1)] : []));
}

const index = (r: Recycle, call: string[]) => r.calls.indexOf(call);
const connects = (r: Recycle) => r.calls.filter((c) => c[1] === "network" && c[2] === "connect");

/** A host config.json as the core host has it: no consoleUrl. */
const hostConfig = () => validateConfigShape({ root: "/home/node/Remudero", claudeBin: "/usr/local/bin/claude" }, "fixture");
const configuredConfig = () =>
  validateConfigShape({ root: "/home/node/Remudero", claudeBin: "/usr/local/bin/claude", consoleUrl: "https://gateway.example.test" }, "fixture");

function withProcessEnv(t: TestContext, name: string, value: string): void {
  const prior = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  });
}

test("W1-T16747 criterion 1: a recycle launch passes RMD_SERVE_API_URL by Serve's container name and connects the started daemon to Serve's network", (t) => {
  const run = recycle(t);
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(launchedValues(run, "RMD_SERVE_API_URL"), ["http://remudero-serve:4317"], "the default Serve container, on its port");
  const joined = connects(run);
  assert.deepEqual(joined.map((c) => c.slice(1)), [["network", "connect", "rmd-net", "fixture-daemon"]], "the default network, the replacement container");
  assert.ok(index(run, joined[0]!) > index(run, replacementRun(run)), "the connect follows the replacement's start");
  assert.ok(!replacementRun(run).some((a) => a === "--network" || a.startsWith("--network=")), "the launch keeps its default bridge");
  assert.ok(!replacementRun(run).some((a) => a === "-p" || a === "--publish" || a.startsWith("--publish=")), "and publishes nothing");

  const named = recycle(t, { env: { RMD_SERVE_DOCKER_NETWORK: "fixture-net", RMD_SERVE_CONTAINER: "fixture-serve" } });
  assert.equal(named.status, 0, named.output);
  assert.deepEqual(launchedValues(named, "RMD_SERVE_API_URL"), ["http://fixture-serve:4317"], "RMD_SERVE_CONTAINER names the host");
  assert.deepEqual(connects(named).map((c) => c.slice(1)), [["network", "connect", "fixture-net", "fixture-daemon"]], "RMD_SERVE_DOCKER_NETWORK names the network");
});

test("W1-T16747 criterion 1: the next recycle accepts the RMD_SERVE_API_URL its predecessor launched with and derives it again", (t) => {
  const first = recycle(t);
  assert.equal(first.status, 0, first.output);
  const [launched] = launchedValues(first, "RMD_SERVE_API_URL");
  assert.ok(launched, "control: the first generation launched with it");
  // The outgoing container now carries exactly what the previous recycle set on it.
  const next = recycle(t, { flags: { "previous-env": `RMD_SERVE_API_URL=${launched}\n` } });
  assert.doesNotMatch(next.output, /REFUSING .*RMD_SERVE_API_URL/, "a name the recycle itself sets is not undeclared drift");
  assert.equal(next.status, 0, next.output);
  assert.deepEqual(launchedValues(next, "RMD_SERVE_API_URL"), ["http://remudero-serve:4317"], "derived again, once, never carried over");
  assert.equal(connects(next).length, 1);
});

test("W1-T16747 criterion 2: the triage client's base URL is RMD_SERVE_API_URL when the recycle set it, and consoleUrl(config) otherwise", (t) => {
  const run = recycle(t);
  assert.equal(run.status, 0, run.output);
  const [launched] = launchedValues(run, "RMD_SERVE_API_URL");
  assert.ok(launched, "control: the recycle launched with RMD_SERVE_API_URL");
  const host = hostConfig();
  const configured = configuredConfig();

  assert.equal(config.serveApiUrl(host, { RMD_SERVE_API_URL: launched }), "http://remudero-serve:4317");
  assert.equal(config.serveApiUrl(configured, { RMD_SERVE_API_URL: launched }), "http://remudero-serve:4317", "it wins over a configured consoleUrl");
  assert.equal(config.serveApiUrl(host, {}), "http://localhost:4317", "unset: the host's consoleUrl default");
  assert.equal(config.serveApiUrl(configured, {}), "https://gateway.example.test", "unset: a configured consoleUrl");
  for (const invalid of ["", "  ", "remudero-serve:4317", "ftp://remudero-serve:4317", "file:///etc/hosts", "not a url"]) {
    assert.equal(config.serveApiUrl(configured, { RMD_SERVE_API_URL: invalid }), "https://gateway.example.test", `invalid ${JSON.stringify(invalid)} falls back`);
  }
  // With no env argument it reads the daemon's own process environment, which the recycle set.
  withProcessEnv(t, "RMD_SERVE_API_URL", launched);
  assert.equal(config.serveApiUrl(host), "http://remudero-serve:4317");

  // The ONE daemon client in run-task.ts (the escalation triage executor) is based on serveApiUrl.
  const runTask = readFileSync(join(REPO_ROOT, "src", "run-task.ts"), "utf8");
  const clients = [...runTask.matchAll(/createDaemonClient\(\{\s*baseUrl:\s*(\w+)\(config\)/g)].map((m) => m[1]);
  assert.equal((runTask.match(/createDaemonClient\(\{/g) ?? []).length, 1, "control: run-task.ts builds one daemon client");
  assert.deepEqual(clients, ["serveApiUrl"]);
});

test("W1-T16747 criterion 3: consoleUrl and the human links built from it never read RMD_SERVE_API_URL", (t) => {
  const run = recycle(t);
  assert.equal(run.status, 0, run.output);
  const [launched] = launchedValues(run, "RMD_SERVE_API_URL");
  assert.ok(launched, "control: the recycle launched with RMD_SERVE_API_URL");
  withProcessEnv(t, "RMD_SERVE_API_URL", launched);
  assert.equal(config.serveApiUrl(hostConfig()), launched, "control: the variable is live in this process");
  assert.equal(config.consoleUrl(hostConfig()), "http://localhost:4317", "consoleUrl keeps its default");
  assert.equal(config.consoleUrl(configuredConfig()), "https://gateway.example.test", "and a configured value");

  // The signed answer link is still based on consoleUrl, and serveApiUrl has exactly one caller in run-task.ts.
  const runTask = readFileSync(join(REPO_ROOT, "src", "run-task.ts"), "utf8");
  assert.match(runTask, /\{ secret: linkSecret, baseUrl: consoleUrl\(config\), nowMs: Date\.now\(\) \}/, "the signed answer link");
  assert.equal((runTask.match(/serveApiUrl\(/g) ?? []).length, 1, "only the triage client reads serveApiUrl");
  // The sweep's operator-notes link keeps reading config.consoleUrl and never the new name.
  const sweep = readFileSync(join(REPO_ROOT, "src", "lib", "sweep.ts"), "utf8");
  assert.ok(sweep.includes('[operator notes](${config.consoleUrl ?? "http://localhost:4317"}/v1/operator-notes'), "the operator-notes link");
  assert.ok(!/serveApiUrl|RMD_SERVE_API_URL/.test(sweep), "sweep.ts never reads the daemon-to-Serve address");
});

test("W1-T16747 criterion 4: a failed connect to Serve's network logs one named line and the recycle completes as it does with the network present", (t) => {
  const healthy = recycle(t);
  const missing = recycle(t, { flags: { "no-network": "" } });
  assert.equal(healthy.status, 0, healthy.output);
  assert.equal(connects(missing).length, 1, "control: the connect was attempted and failed");
  assert.equal(missing.status, 0, missing.output);
  const named = missing.output.split("\n").filter((line) => line.includes("rmd-net"));
  assert.equal(named.length, 1, `one line names the network:\n${named.join("\n")}`);
  assert.match(named[0]!, /did not join Serve's network rmd-net/);
  assert.match(named[0]!, /network rmd-net not found/, "and carries docker's own reason");
  // The replacement completes exactly as it does when the connect succeeds: the same docker steps in order,
  // the same launch, and the PAUSE released.
  const steps = (r: Recycle) => r.calls.map((c) => c.slice(0, 3).join(" "));
  assert.deepEqual(steps(missing), steps(healthy));
  const launch = (r: Recycle) => replacementRun(r).map((a) => a.split(r.root).join("<root>"));
  assert.deepEqual(launch(missing), launch(healthy));
  assert.equal(missing.paused, false, "the recycle's PAUSE is released");
  for (const r of [healthy, missing]) assert.match(r.output, /Next: \.\/deploy\/verify-image\.sh --expect sha256:PULLED/, "the recycle ran to its end");
});
