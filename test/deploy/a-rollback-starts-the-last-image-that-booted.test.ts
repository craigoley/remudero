// W1-T18400 — A ROLLBACK STARTS AN IMAGE THAT BOOTED. The recycle always starts the newest published image, so the old
// rollback stopped the daemon a second time and started the image that had just failed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { realDeployDeps, runDeployCycle, type DeployDeps } from "#src/lib/deployer.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAEMON = "remudero-daemon";
const KEPT = `${DAEMON}-last-booted`;
const image = (digit: string): string => `sha256:${digit.repeat(64)}`;
const OLD = image("a"), NEW = image("b");

/** The real recycle backend over a Docker that keeps its containers in `containers`. The recycle starts NEW, or the image it is given. */
function host(t: TestContext, o: { kept?: string; dockerFails?: string; recycleFails?: (args: string[]) => boolean } = {}) {
  const root = ownedFixtureDir(t, "rollback-image").dir;
  mkdirSync(join(root, "deploy"));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "deploy/recycle-container.sh"), "");
  writeFileSync(join(root, "state/ledger.ndjson"), "");
  const containers = new Map([[DAEMON, OLD], ...(o.kept === undefined ? [] : [[KEPT, o.kept] as const])]);
  const recycles: string[][] = [], docker: string[][] = [], logged: Array<Record<string, unknown>> = [], alerts: string[] = [], events: string[] = [];
  const real = realDeployDeps({
    installPath: root, stateRoot: root, daemonLabel: "d", serveLabel: "s", servePort: 4317, uid: 1, ledgerPath: join(root, "state/ledger.ndjson"),
    log: (step, data) => logged.push({ step, ...data }), sleep: () => {},
    execFile: (cmd, args) => {
      if (cmd === "launchctl") throw Object.assign(new Error("absent"), { code: "ENOENT" });
      if (cmd === "bash") {
        recycles.push(args.slice(args.indexOf(join(root, "deploy/recycle-container.sh")) + 1));
        if (o.recycleFails?.(args)) throw new Error("recycle-container: REFUSING — the real worker smoke FAILED");
        const at = args.indexOf("--local-image");
        containers.set(DAEMON, at < 0 ? NEW : args[at + 1]!);
        events.push("recycle");
        return "";
      }
      if (cmd !== "docker" || args[0] !== "container") return "";
      docker.push(args);
      if (args[1] === o.dockerFails) throw new Error("Cannot connect to the Docker daemon");
      if (args[1] === "inspect") {
        const found = containers.get(args.at(-1)!);
        if (found === undefined) throw new Error("No such container");
        return `${found}\n`;
      }
      if (args[1] === "rm") containers.delete(args[2]!);
      if (args[1] === "create") containers.set(args[args.indexOf("--name") + 1]!, args.at(-2)!);
      return "";
    },
  });
  const deploy = (healthy: boolean) => runDeployCycle({
    log: real.log, restartBackends: real.restartBackends, now: () => 1000, fetch: () => {}, installHead: () => "a".repeat(40), runningHead: () => "a".repeat(40),
    originMain: () => "b".repeat(40), markerPresent: () => false, autoMode: () => true, lastFailedHead: () => undefined, dirtyFiles: () => [], incomingFiles: () => [],
    pullFf: () => {}, resetHard: () => events.push("reset"), probeIdle: () => ({ workers: 0, inflightLocks: 0, worktreeLocks: 0 }), kickstart: () => {},
    waitBootHealth: () => ({ bootObserved: healthy, crashCount: 0, rowsSeen: [], container: "stopped-or-restarted" }),
    alert: (message) => alerts.push(message), clearMarker: () => events.push("marker"),
    kickstartConsole: () => {}, consolePid: () => 1, waitConsoleUp: () => true, alertConsoleOnly: () => {},
  } satisfies DeployDeps);
  const row = (step: string) => logged.find((r) => r.step === step);
  return { containers, recycles, docker, alerts, events, row, deploy };
}

test("W1-T18400: a rollback starts the last image that booted", (t) => {
  const h = host(t, { kept: OLD });
  const out = h.deploy(false);
  assert.deepEqual(h.recycles, [[], ["--local-image", OLD]]);
  assert.equal(h.containers.get(DAEMON), OLD);
  assert.deepEqual(h.events, ["recycle", "recycle", "reset", "marker"], "the checkout moves back after the image, not before it");
  assert.equal(h.row("deploy.unhealthy_rollback")?.image, OLD);
  assert.match(out.reason, /^health-check-failed-rolled-back/);
  assert.match(h.alerts[0]!, /rolled back to/);
});

test("W1-T18400: with no other image that booted, the daemon is left as it is and the operator is told", (t) => {
  for (const [kept, why] of [[undefined, "no image is recorded as booted"], [NEW, "the last image that booted is the one that failed"]] as const) {
    const h = host(t, { kept });
    const out = h.deploy(false);
    assert.deepEqual([h.recycles.length, h.events], [1, ["recycle", "marker"]], "no second stop, and the checkout stays");
    assert.equal(h.row("deploy.unhealthy_left_running")?.no_rollback, why);
    assert.equal(h.row("deploy.unhealthy_rollback"), undefined);
    assert.ok(h.alerts.length === 1 && h.alerts[0]!.includes(`left as it is: ${why}`), h.alerts[0]);
    assert.match(out.reason, /^health-check-failed-left-running/);
  }
});

test("W1-T18400: a refused rollback is told too", (t) => {
  const h = host(t, { kept: OLD, recycleFails: (args) => args.includes("--local-image") });
  h.deploy(false);
  assert.equal(h.containers.get(DAEMON), NEW);
  assert.match(h.alerts[0]!, /the rollback was refused: .*worker smoke FAILED/);
  assert.ok(!h.events.includes("reset"));
});

test("W1-T18400: a healthy deploy keeps its image for a later rollback", (t) => {
  for (const kept of [undefined, OLD]) {
    const h = host(t, { kept });
    h.deploy(true);
    assert.equal(h.containers.get(KEPT), NEW);
    assert.ok(h.docker.find((args) => args[1] === "create")?.includes("rmd.keep=last-booted"));
    assert.equal(h.row("deploy.booted_image_kept")?.image, NEW);
  }
  const same = host(t, { kept: NEW });
  same.deploy(true);
  assert.ok(same.docker.every((args) => args[1] === "inspect"), "the same image is not kept twice");
  for (const dockerFails of ["inspect", "create"]) {
    const h = host(t, { dockerFails });
    assert.equal(h.deploy(true).deployed, true, "a record that fails does not fail the deploy");
    assert.ok(h.row("deploy.booted_image_not_kept"), dockerFails);
  }
});

const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$S/calls"
case "$1 $2" in
  "image inspect")
    case "$*" in *Config.Env*) exit 0 ;; esac
    want="\${!#}"; [ "$3" = --format ] || want="$3"
    [ -e "$S/images/$want" ] && echo "$want"; exit ;;
  "container run") echo "WORKER-SMOKE PASS fixture"; exit 0 ;;
esac
case "$1" in
  inspect)
    case "$*" in
      *Config.Env*) echo GH_TOKEN=fixture-token ;;
      *Mounts*) printf '%s\\t/home/node/Remudero\\ttrue\\n%s\\t/home/node/.claude\\ttrue\\n' "$RMD_STATE_DIR" "$RMD_CLAUDE_DIR" ;;
      *State.Running*) echo true ;;
      *'{{.Id}}'*) echo fixture-id ;;
      *) cat "$S/running" ;;
    esac ;;
  run) for a in "$@"; do case "$a" in sha256:*) echo "$a" > "$S/running" ;; esac; done; echo started ;;
esac
exit 0
`;

/** The real recycle script with `--local-image`, over a Docker that has the images in `images`. */
function recycleLocal(t: TestContext, wanted: string, images: string[]) {
  const root = ownedFixtureDir(t, "rollback-recycle").dir;
  for (const dir of ["bin", "home", "claude", "tmp", "store/images", "state/state/inflight"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "bin/docker"), FAKE_DOCKER, { mode: 0o755 });
  writeFileSync(join(root, "bin/az"), "#!/usr/bin/env bash\necho az >> \"$S/calls\"\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(root, "key"), "fixture-key\n", { mode: 0o600 });
  writeFileSync(join(root, "store/running"), `${NEW}\n`);
  for (const id of images) writeFileSync(join(root, "store/images", id), "");
  const run = spawnSync("bash", [join(REPO_ROOT, "deploy/recycle-container.sh"), "--local-image", wanted], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000,
    env: {
      ...process.env, S: join(root, "store"), HOME: join(root, "home"), PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: join(root, "tmp"),
      RMD_STATE_DIR: join(root, "state"), RMD_CLAUDE_DIR: join(root, "claude"), RMD_CODEX_DIR: join(root, "absent"), RMD_CONTAINER_CONFIG_DIR: join(root, "absent"),
      RMD_DAEMON_CONTAINER: DAEMON, RMD_RECYCLE_FIRST_BOOT: "1", RMD_RECYCLE_POLL_S: "1", RMD_RECYCLE_WAIT_S: "5", RMD_RECYCLE_DOCKERENV_PATH: join(root, "no-marker"),
      RMD_OPENWEIGHT_API_KEY_PATH: join(root, "key"), GH_TOKEN: "fixture-token", GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "",
      RMD_INSTANCE_REGISTRY: undefined, RMD_RECYCLE_SKIP_RECLAIM: "1",
    },
  });
  const calls = existsSync(join(root, "store/calls")) ? readFileSync(join(root, "store/calls"), "utf8").trim().split("\n") : [];
  return { status: run.status, output: run.stdout + run.stderr, calls, running: readFileSync(join(root, "store/running"), "utf8").trim() };
}

test("W1-T18400: the recycle starts a local image without a login or a pull, and refuses one that is gone", (t) => {
  const kept = recycleLocal(t, OLD, [OLD, NEW]);
  assert.equal(kept.status, 0, kept.output);
  assert.equal(kept.running, OLD);
  assert.deepEqual(kept.calls.filter((c) => c === "az" || c.startsWith("pull")), []);
  const gone = recycleLocal(t, OLD, [NEW]);
  assert.notEqual(gone.status, 0);
  assert.match(gone.output, /the local image sha256:a+ is not on this host/);
  assert.deepEqual(gone.calls.filter((c) => /^(?:stop|rm|run|pull) /.test(c)), [], "the running daemon is untouched");
});

test("W1-T18400: the host's container clean-up leaves the kept image alone", () => {
  const prunes = readFileSync(join(REPO_ROOT, "deploy/host-update.sh"), "utf8").split("\n").filter((line) => /^\s*docker container prune/.test(line));
  assert.ok(prunes.length > 0);
  for (const line of prunes) assert.match(line, /--filter 'label!=rmd\.keep'/);
});
