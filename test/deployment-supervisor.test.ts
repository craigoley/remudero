import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deploymentPaths, writeDeploymentRequest } from "#src/lib/deployment-control.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SHA = "a".repeat(40);
const PRIOR_SHA = "b".repeat(40);
const PUSH_TIP = "f".repeat(40);
const DIGEST = `sha256:${"c".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"d".repeat(64)}`;
const KEY = "sample-supervisor-capability-" + "e".repeat(32);
const NOW = 1_790_000_000;
const TARGET = { sha: SHA, digest: DIGEST };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-deployment-supervisor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = deploymentPaths(root);
  const bin = join(root, "bin");
  const key = join(root, "key");
  const calls = join(root, "calls");
  mkdirSync(paths.dir, { recursive: true });
  mkdirSync(bin);
  writeFileSync(key, KEY);
  writeFileSync(calls, "");
  const shim = (name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  shim("git", `
while [ "$1" != rev-parse ] && [ "$1" != show ] && [ "$1" != log ] && [ "$1" != rev-list ] && [ "$1" != diff ] && [ "$1" != merge-base ] && [ "$1" != for-each-ref ]; do
  shift
  [ "$#" -gt 0 ] || exit 99
done
case "$1" in
  rev-parse) if [ "$FIXTURE_CHANGE" = multi-push ]; then echo '${PUSH_TIP}'; else echo '${SHA}'; fi ;;
  log) if [ "$5" = '${PUSH_TIP}' ]; then echo '${SHA}'; else echo "$5"; fi ;;
  rev-list)
    if [ "$2" = --first-parent ]; then echo '${PUSH_TIP}';
    elif [ "$5" = '${SHA}' ]; then printf '%s %s\\n' "$5" '${PRIOR_SHA}'; else printf '%s\\n' "$5"; fi ;;
  diff)
    if [ "$FIXTURE_CHANGE" = baked ] || [ "$FIXTURE_CHANGE" = multi-push ] || [ "$7" = '${PRIOR_SHA}' ]; then
      printf '%s\\n' deploy/Dockerfile
    else
      printf '%s\\n' package-lock.json
    fi ;;
  show)
    case "$2" in
      *:src/lib/baked-runtime-inputs.ts) printf '%s\\n' '"src/lib/baked-runtime-inputs.ts"' ;;
      *:package.json) printf '%s\\n' '{}' ;;
      *:package-lock.json)
        version=1
        if [ "$FIXTURE_CHANGE" = lock ] && [ "$2" = '${SHA}:package-lock.json' ]; then version=2; fi
        printf '{"lockfileVersion":3,"packages":{"":{},"node_modules/baked":{"version":"%s"}}}\\n' "$version" ;;
      *) exit 99 ;;
    esac ;;
  merge-base) exit 1 ;;
  for-each-ref)
    if [ "$FIXTURE_CHANGE" = multi-push ]; then
      printf 'image/20260921-%s %s\\n' '${PUSH_TIP.slice(0, 7)}' '${PUSH_TIP}'
    fi ;;
esac`);
  shim("docker", `
printf 'docker %s\\n' "$*" >> "$FIXTURE_CALLS"
case "$1 $2" in
  'manifest inspect')
    case "$FIXTURE_REGISTRY" in
      missing) echo "manifest unknown" >&2; exit 1 ;;
      unreadable) echo "network unavailable" >&2; exit 1 ;;
      *) printf '{"Descriptor":{"digest":"%s"}}\\n' "$FIXTURE_DIGEST" ;;
    esac ;;
  'pull '*)
    if [ "$FIXTURE_RECYCLE" = pull-refusal ]; then echo "private pull refusal"; exit 1; fi
    touch "$FIXTURE_ROOT/pulled" ;;
  'inspect --format') printf '%s\\n' '${OTHER_DIGEST}' ;;
  'image inspect')
    case "$4" in
      *Id*)
        [ -f "$FIXTURE_ROOT/pulled" ] && [ "$5" = "synthwatcholey0620.azurecr.io/remudero@$FIXTURE_DIGEST" ] || exit 99
        if [ "$FIXTURE_RECYCLE" = wrong-revision ]; then echo '${OTHER_DIGEST} ${PRIOR_SHA}'; else echo '${OTHER_DIGEST} ${SHA}'; fi ;;
      *Label*) if [ -f "$FIXTURE_ROOT/replaced" ]; then echo '${SHA}'; else echo "$FIXTURE_RUNNING"; fi ;;
      *RepoDigests*) echo "synthwatcholey0620.azurecr.io/remudero@$FIXTURE_RUNNING_DIGEST" ;;
      *) exit 99 ;;
    esac ;;
  *) exit 99 ;;
esac`);
  shim("recycle", `
printf 'recycle %s\\n' "$*" >> "$FIXTURE_CALLS"
case "$FIXTURE_RECYCLE" in
  runtime-drift) echo "recycle-container: FAILED RUNTIME CONTRACT — private probe detail"; exit 1 ;;
  missing-verdict) exit 0 ;;
esac
touch "$FIXTURE_ROOT/replaced"
echo 'recycle-container: runtime contract healthy — {"status":"healthy","checked":4,"drift":[]}'`);
  shim("verify", `
printf 'verify %s\\n' "$*" >> "$FIXTURE_CALLS"
if [ "$FIXTURE_VERIFY" = fail ]; then echo "private registry verification stderr" >&2; exit 1; fi`);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    RMD_STATE_DIR: root,
    RMD_DEPLOY_HOST_DIR: join(root, "host"),
    RMD_DEPLOY_CHECKOUT: root,
    RMD_DEPLOY_CAPABILITY_KEY_PATH: key,
    RMD_DEPLOY_NODE: process.execPath,
    RMD_DEPLOY_RECYCLE: join(bin, "recycle"),
    RMD_DEPLOY_VERIFY: join(bin, "verify"),
    REGISTRY: "synthwatcholey0620",
    IMAGE: "remudero",
    FIXTURE_CALLS: calls,
    FIXTURE_ROOT: root,
    FIXTURE_REGISTRY: "found",
    FIXTURE_DIGEST: DIGEST,
    FIXTURE_CHANGE: "baked",
    FIXTURE_RECYCLE: "healthy",
    FIXTURE_VERIFY: "healthy",
    FIXTURE_RUNNING: PRIOR_SHA,
    FIXTURE_RUNNING_DIGEST: DIGEST,
  };
  const tick = (now = NOW, override: Record<string, string> = {}) => {
    const run = spawnSync("bash", [join(REPO_ROOT, "deploy/deployment-supervisor.sh")], {
      env: { ...env, ...override, RMD_DEPLOY_NOW_S: String(now) },
      encoding: "utf8",
      timeout: 45_000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
  };
  const log = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  const snapshot = () => JSON.parse(readFileSync(paths.readiness, "utf8"));
  const receipt = () => JSON.parse(readFileSync(paths.receipt, "utf8"));
  const sign = (target = TARGET, issued = NOW * 1000) => {
    assert.equal(writeDeploymentRequest(root, target, KEY, issued).ok, true);
    return readFileSync(paths.request, "utf8");
  };
  return { root, paths, sign, snapshot, receipt, tick, log };
}

test("test/deployment-supervisor.test.ts finds the exact baked or dependency-changing SHA without pulling", t => {
  const h = fixture(t);
  h.tick(NOW, { FIXTURE_CHANGE: "lock" });
  assert.equal(h.snapshot().state, "ready");
  assert.equal(h.snapshot().sha, SHA);
  assert.equal(h.snapshot().digest, DIGEST);
  const readyInode = statSync(h.paths.readiness).ino;
  h.tick(NOW + 60, { FIXTURE_CHANGE: "lock" });
  assert.equal(statSync(h.paths.readiness).ino, readyInode);
  assert.equal(h.log().filter(line => line.startsWith("docker manifest")).length, 1);

  h.tick(NOW + 120, { FIXTURE_CHANGE: "format", FIXTURE_RUNNING: PRIOR_SHA });
  assert.equal(h.snapshot().sha, PRIOR_SHA, "a formatting-only lockfile change is skipped");
  assert.equal(h.snapshot().state, "current");
  assert.ok(h.log().some(line => line.endsWith(`remudero:${PRIOR_SHA}`)));

  h.tick(NOW + 180, { FIXTURE_REGISTRY: "unreadable" });
  assert.equal(h.snapshot().state, "unknown");
  assert.equal(h.snapshot().reason, "registry-unreadable");
  assert.ok(h.log().every(line => /^docker (manifest|inspect|image inspect) /.test(line)));
  assert.equal(existsSync(h.paths.request), false);
});

test("test/deployment-supervisor.test.ts observes the published main tip of a multi-commit push", t => {
  const h = fixture(t);
  h.tick(NOW, { FIXTURE_CHANGE: "multi-push" });
  assert.equal(h.snapshot().state, "ready");
  assert.equal(h.snapshot().sha, PUSH_TIP);
  assert.deepEqual(h.log().filter(line => line.startsWith("docker manifest")), [
    `docker manifest inspect --verbose synthwatcholey0620.azurecr.io/remudero:${PUSH_TIP}`,
  ]);
});

test("test/deployment-supervisor.test.ts persists two five-minute waits and bounded backoff across processes", t => {
  const h = fixture(t);
  const missing = { FIXTURE_REGISTRY: "missing" };
  const next = (at: number) => new Date(at * 1000).toISOString();
  let at = NOW;
  for (const [index, delay] of [300, 300, 600, 1200, 2400, 3600, 3600].entries()) {
    h.tick(at, missing);
    assert.equal(h.snapshot().state, "build_pending");
    assert.equal(h.snapshot().next_check_at, next(at + delay));
    h.tick(at + delay - 1, missing);
    assert.equal(h.log().filter(line => line.startsWith("docker manifest")).length, index + 1);
    at += delay;
  }
  h.tick(at);
  assert.equal(h.snapshot().state, "ready");
});

test("test/deployment-supervisor.test.ts refuses stale, unsigned, mismatched, and interrupted claims", t => {
  const h = fixture(t);
  const refusal = (reason: string, overrides: Record<string, string> = {}) => {
    h.tick(NOW, overrides);
    assert.equal(h.receipt().outcome, "refused");
    assert.equal(h.receipt().reason, reason);
    assert.equal(existsSync(h.paths.request), false);
    assert.ok(h.log().every(line => /^docker (manifest|inspect|image inspect) /.test(line)));
  };
  h.sign(TARGET, (NOW - 601) * 1000);
  refusal("stale");
  const { signature, ...unsigned } = JSON.parse(h.sign());
  writeFileSync(h.paths.request, JSON.stringify(unsigned));
  refusal("unsigned");
  h.sign({ sha: PRIOR_SHA, digest: DIGEST });
  refusal("sha-mismatch");
  h.sign();
  refusal("digest-mismatch", { FIXTURE_DIGEST: OTHER_DIGEST });
  const signed = JSON.parse(h.sign());
  writeFileSync(h.paths.request, JSON.stringify({ ...signed, signature }));
  refusal("bad-signature");
  writeFileSync(h.paths.claimed, h.sign());
  rmSync(h.paths.request);
  h.tick();
  assert.equal(existsSync(h.paths.claimed), false);
  assert.ok(h.log().every(line => /^docker (manifest|inspect|image inspect) /.test(line)));
});

test("test/deployment-supervisor.test.ts claims once and recycles and verifies the exact approved SHA and digest", t => {
  const h = fixture(t);
  const request = h.sign();
  h.tick();
  assert.equal(h.snapshot().state, "succeeded");
  assert.deepEqual(h.receipt(), {
    version: 1, outcome: "succeeded", sha: SHA, digest: DIGEST, finished_at: new Date(NOW * 1000).toISOString(),
  });
  writeFileSync(h.paths.request, request);
  h.tick(NOW + 60);
  assert.equal(h.receipt().reason, "replayed");
  assert.deepEqual(h.log().filter(line => /^(docker pull|recycle|verify) /.test(line)), [
    `docker pull synthwatcholey0620.azurecr.io/remudero@${DIGEST}`,
    `recycle --tag ${SHA} --local-image ${OTHER_DIGEST}`,
    `verify --local-image-id ${OTHER_DIGEST}`,
  ]);
});

test("test/deployment-supervisor.test.ts replaces cached readiness when the tag recheck refuses approval", async t => {
  for (const [registry, state, reason] of [
    ["missing", "build_pending", "tag-missing"],
    ["unreadable", "unknown", "registry-unreadable"],
  ]) {
    await t.test(registry, child => {
      const h = fixture(child);
      h.tick();
      assert.equal(h.snapshot().state, "ready");
      h.sign();
      h.tick(NOW + 60, { FIXTURE_REGISTRY: registry });
      assert.equal(h.receipt().reason, reason);
      assert.equal(h.snapshot().state, state);
      assert.equal(h.snapshot().actionable, false);
      assert.equal(h.snapshot().next_check_at, new Date((NOW + 360) * 1000).toISOString());
      h.tick(NOW + 120);
      assert.equal(h.snapshot().state, state);
      assert.equal(h.log().filter(line => line.startsWith("docker manifest")).length, 2);
      assert.ok(h.log().every(line => /^docker (manifest|inspect|image inspect) /.test(line)));
    });
  }
});

test("test/deployment-supervisor.test.ts records verification or recycler failure without retrying", async t => {
  for (const [recycle, verify, runningDigest, reason] of [
    ["pull-refusal", "healthy", DIGEST, "image-pull-failed"],
    ["wrong-revision", "healthy", DIGEST, "pulled-image-mismatch"],
    ["runtime-drift", "healthy", DIGEST, "runtime-contract-drift"],
    ["missing-verdict", "healthy", DIGEST, "runtime-contract-unreadable"],
    ["healthy", "healthy", OTHER_DIGEST, "running-image-mismatch"],
    ["healthy", "fail", DIGEST, "image-verify-failed"],
  ]) {
    await t.test(reason, child => {
      const h = fixture(child);
      h.sign();
      h.tick(NOW, { FIXTURE_RECYCLE: recycle, FIXTURE_VERIFY: verify, FIXTURE_RUNNING_DIGEST: runningDigest });
      assert.equal(h.snapshot().state, "failed");
      assert.equal(h.receipt().outcome, "failed");
      assert.equal(h.receipt().reason, reason);
      assert.doesNotMatch(JSON.stringify(h.receipt()), /private|\/|token/i);
      h.tick(NOW + 60);
      const recycles = reason === "image-pull-failed" || reason === "pulled-image-mismatch" ? 0 : 1;
      assert.equal(h.log().filter(line => line.startsWith("recycle ")).length, recycles);
      assert.equal(h.log().filter(line => line.startsWith("verify ")).length, verify === "fail" ? 1 : 0);
    });
  }
});

test("test/deployment-supervisor.test.ts installer defaults to a read-only check", t => {
  const h = fixture(t);
  const stateDir = join(h.root, "target");
  mkdirSync(join(stateDir, "state"), { recursive: true });
  const key = join(h.root, "not-minted");
  const units = join(h.root, "units");
  const control = join(h.root, "systemctl");
  const controlCalls = join(h.root, "systemctl-calls");
  writeFileSync(control, '#!/usr/bin/env bash\nprintf "%s\\n" "$*" > "$FIXTURE_SYSTEMCTL_CALLS"\nexit 1\n', { mode: 0o755 });
  const run = spawnSync("bash", [join(REPO_ROOT, "deploy/install-deployment-supervisor.sh")], {
    env: {
      ...process.env,
      RMD_STATE_DIR: stateDir, RMD_UNIT_DIR: units, RMD_DEPLOY_CAPABILITY_KEY_PATH: key,
      RMD_INSTANCE_REGISTRY: join(h.root, "no-instance-registry"),
      RMD_SYSTEMCTL_CMD: control, FIXTURE_SYSTEMCTL_CALLS: controlCalls,
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(readFileSync(controlCalls, "utf8").trim(), "is-enabled --quiet rmd-deployment-supervisor.timer");
  assert.equal(existsSync(key), false);
  assert.equal(existsSync(units), false);
  assert.equal(existsSync(join(stateDir, "state", "DEPLOY_IMAGE_MANUAL")), false);
  assert.equal(existsSync(deploymentPaths(stateDir).request), false);
});

test("test/deployment-supervisor.test.ts commissioning checks live mounts and installs only with explicit approval", t => {
  const h = fixture(t);
  const key = join(h.root, "capability", "key");
  const stateDir = join(h.root, "target");
  mkdirSync(join(stateDir, "state"), { recursive: true });
  const units = join(h.root, "units");
  const calls = join(h.root, "install-calls");
  const bin = join(h.root, "bin");
  const control = join(bin, "systemctl");
  writeFileSync(control, '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$FIXTURE_INSTALL_CALLS"\n', { mode: 0o755 });
  writeFileSync(join(bin, "docker"), '#!/usr/bin/env bash\n[ "$1" = inspect ] || exit 99\nprintf "%s\\n" "$FIXTURE_DAEMON_MOUNT"\n');
  const run = (mount: string, ...args: string[]) => spawnSync("bash", [join(REPO_ROOT, "deploy/install-deployment-supervisor.sh"), ...args], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RMD_STATE_DIR: stateDir, RMD_UNIT_DIR: units, RMD_DEPLOY_CAPABILITY_KEY_PATH: key,
      RMD_INSTANCE_REGISTRY: join(h.root, "no-instance-registry"), RMD_DEPLOY_NODE: process.execPath,
      RMD_SYSTEMCTL_CMD: control, FIXTURE_INSTALL_CALLS: calls, FIXTURE_DAEMON_MOUNT: mount,
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  const state = join(stateDir, "state");
  const refused = run(join(h.root, "capability"), "--install");
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /capability key would be inside a daemon mount/);
  assert.equal(existsSync(key), false);
  assert.equal(existsSync(calls), false);

  const installed = run(state, "--install");
  assert.equal(installed.status, 0, installed.stderr);
  const secret = readFileSync(key, "utf8").trim();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.ok(existsSync(join(state, "DEPLOY_IMAGE_MANUAL")));
  assert.ok(!existsSync(deploymentPaths(stateDir).request));
  assert.ok(!installed.stdout.includes(secret));
  assert.match(installed.stdout, /RMD_DEPLOY_CAPABILITY_KEY_PATH=.*deploy\/serve-container.sh --replace/);
  assert.equal(run(state, "--check").status, 0);
  assert.equal(readFileSync(calls, "utf8"), "daemon-reload\nenable --now rmd-deployment-supervisor.timer\nis-enabled --quiet rmd-deployment-supervisor.timer\n");

  const serveRepo = join(h.root, "serve-repo");
  mkdirSync(serveRepo);
  writeFileSync(join(bin, "docker"), '#!/usr/bin/env bash\n[ "$1" = network ]\n');
  const launched = spawnSync("bash", [join(REPO_ROOT, "deploy/serve-container.sh"), "--dry-run"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: h.root, GH_TOKEN: "fixture-token",
      RMD_STATE_DIR: stateDir, RMD_SERVE_REPO_DIR: serveRepo,
      RMD_SERVE_DOCKERENV_PATH: join(h.root, "not-containerized"),
      RMD_DEPLOY_CAPABILITY_KEY_PATH: key,
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(launched.status, 0, launched.stderr);
  const argv = launched.stdout.split("\n").find(line => line.startsWith("  docker run"));
  assert.ok(argv?.includes(`-v ${key}:/home/node/.rmd-deployment-capability.key:ro`));
  assert.ok(argv?.includes("-e RMD_DEPLOY_CAPABILITY_KEY_FILE=/home/node/.rmd-deployment-capability.key"));
  assert.ok(!launched.stdout.includes(secret));
});
