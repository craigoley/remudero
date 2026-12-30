import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { withInstanceRegistryRuntime, trustedInstanceRegistryLaunchPacket } from "#src/lib/instance-registry-selection.js";

const SCRIPT = join(REPO_ROOT, "deploy", "recycle-container.sh");

/**
 * `deploy/recycle-container.sh` REPLACES THE RUNNING `remudero-daemon` CONTAINER. W1-T1010: the
 * seven-step recycle existed only in chat, and skipping any one step took the fleet down TWICE in
 * one day — a recycle that never cleared `state/drain.lock` spent docker's `on-failure:5` budget to
 * `count=5 exited`; a recycle run without pausing first found three workers mid-run; a failed
 * `docker pull` was followed by a `docker run` that silently relaunched the stale cached image.
 *
 * THIS SCRIPT'S REFUSALS ARE THE DELIVERABLE, so this suite drives each one directly rather than
 * reading the source for it — the same technique test/host-update-reclaim.test.ts and
 * test/verify-image-probes.test.ts use: stub `docker` and `az` on PATH, run the REAL script, record
 * every invocation in order, and assert on the recording. NO DOCKER DAEMON IS REQUIRED, which is the
 * point — a live rehearsal of "kill three mid-run workers" is not something a test should risk.
 */

interface Call {
  bin: string;
  argv: string[];
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  calls: Call[];
  fixtureRecordingDir: string;
  fixtureStubDir: string;
}

/**
 * The five names `deploy/Dockerfile` bakes into the image itself (rationale 4) — never in
 * `RMD_DAEMON_RUNTIME_ENV_VARS`, so a recycle must never re-pass any of these via `-e`.
 */
const IMAGE_ENV_LINES = ["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_VERSION=22.11.0", "YARN_VERSION=1.22.22", "HOME=/home/node", "DISABLE_AUTOUPDATER=1"];

/** The declared runtime names (deploy/runtime-env-vars.sh), with fixture values for the stub. */
const DECLARED_RUNTIME_FIXTURE: Record<string, string> = {
  GH_TOKEN: "captured-token-value",
  RMD_RESTART_THROTTLE_S: "300",
  RMD_FRESHNESS_RESTART_MAX: "100",
  GH_APP_ID: "app-id-fixture",
  GH_APP_INSTALLATION_ID: "install-id-fixture",
  GH_APP_PRIVATE_KEY_PATH: "/path/to/key.pem",
  RMD_GIT_AUTHOR_NAME: "Vercel Recognized Author",
  RMD_GIT_AUTHOR_EMAIL: "vercel-recognized-author@example.com",
  // W1-T2932: the heap ceiling. Its VALUE is a host sizing decision and deliberately not declared
  // anywhere in this repo; only the NAME is, so a recycle carries whatever the live container holds.
  NODE_OPTIONS: "--max-old-space-size=8192",
  // W1-T3603: the open-weight adapter's credential. The fixture value is deliberately
  // distinctive so the never-printed assertion below can search for it verbatim rather than
  // matching a substring some unrelated output happens to contain.
  RMD_OPENWEIGHT_API_KEY: "openweight-key-fixture-3f9c1d",
  RMD_CASH_EASTUS_API_KEY: "eastus-key-fixture-8ca921",
  RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.test/anthropic",
  RMD_FOUNDRY_CLAUDE_API_KEY: "foundry-key-fixture-6b84d2",
  RMD_INSTANCE_REGISTRY: "/fixture/legacy-catalog.yaml",
  RMD_INSTANCE_REGISTRY_DIGEST: "a".repeat(64),
  RMD_INSTANCE_REGISTRY_FILE_BINDING: "b".repeat(64),
  // W1-T13437: the spawn helper's off switch, so an operator's `off` survives a recycle.
  RMD_SPAWN_HELPER: "off",
};

/** The image env plus every declared runtime var at its fixture value, one override or drop applied. */
function containerEnvLines(opts: { drop?: string | string[]; extra?: string; override?: [string, string]; overrides?: Record<string, string> } = {}): string[] {
  const lines = [...IMAGE_ENV_LINES];
  // W1-T11454: a digest or binding with no mount is selected state a bare recycle refuses, so only a selection fixture carries them.
  const drops = new Set(["RMD_INSTANCE_REGISTRY_DIGEST", "RMD_INSTANCE_REGISTRY_FILE_BINDING",
    ...(Array.isArray(opts.drop) ? opts.drop : opts.drop ? [opts.drop] : [])]);
  const overrides = { ...opts.overrides };
  if (opts.override) overrides[opts.override[0]] = opts.override[1];
  for (const [name, value] of Object.entries(DECLARED_RUNTIME_FIXTURE)) {
    if (drops.has(name)) continue;
    if (Object.hasOwn(overrides, name)) {
      lines.push(`${name}=${overrides[name]}`);
    } else {
      lines.push(`${name}=${value}`);
    }
  }
  if (opts.extra) lines.push(opts.extra);
  return lines;
}

/** Per-STUB_MODE container env, as raw `docker inspect --format Config.Env`-shaped lines. */
const CONTAINER_ENV_BY_MODE: Record<string, string[]> = {
  good: containerEnvLines(),
  "tag-moved": containerEnvLines(),
  "pull-fail": containerEnvLines(),
  "wrong-image": containerEnvLines(),
  "tag-moved-in-wait": containerEnvLines(),
  "hung-fixrung": containerEnvLines(),
  "busy-fixrung": containerEnvLines(),
  "busy-codex-fixrung": containerEnvLines(),
  "hung-plus-dispatch": containerEnvLines(),
  "image-env-unknown": containerEnvLines(),
  "no-token": containerEnvLines({ drop: "GH_TOKEN" }),
  "undeclared-var": containerEnvLines({ extra: "SOME_UNKNOWN_VAR=surprise" }),
  "derived-var": containerEnvLines({ extra: "RMD_WORKER_HOME_DIR=/home/node/Remudero:/home/node/rmd-scratch/worker-home" }),
  // The container's own GH_APP_ID (an operator override) differs from what the (contrived, for
  // this fixture only) image itself bakes in — see IMAGE_ENV_BY_MODE below. A name-only diff would
  // read this as "unchanged from the image" and silently revert it (rationale 5, bullet 1).
  "shadow-declared": containerEnvLines({ override: ["GH_APP_ID", "real-appid"] }),
  "node-options-other-flag": containerEnvLines({ overrides: { NODE_OPTIONS: "--enable-source-maps --max-old-space-size=8192" } }),
  // Operator ruling 2026-10-19: a container the launcher (or an earlier recycle) started under the ruled
  // memory flags, with an older semi-space value to be replaced.
  "memory-flags-carried": containerEnvLines({
    overrides: { NODE_OPTIONS: "--max-old-space-size=8192 --max-semi-space-size 64 --enable-source-maps --max_semi_space_size=32" },
    extra: "GLIBC_TUNABLES=glibc.malloc.arena_max=2:glibc.malloc.trim_threshold=131072",
  }),
  "git-author-shell-seed": containerEnvLines({ drop: ["RMD_GIT_AUTHOR_NAME", "RMD_GIT_AUTHOR_EMAIL"] }),
  "git-author-live": containerEnvLines({
    overrides: {
      RMD_GIT_AUTHOR_NAME: "Live Container Author",
      RMD_GIT_AUTHOR_EMAIL: "live-container-author@example.com",
    },
  }),
};

/** The shared tag's env after another instance pulled a new Node base: only NODE_VERSION moved. */
const TAG_MOVED_IMAGE_ENV = IMAGE_ENV_LINES.map((line) => (line.startsWith("NODE_VERSION=") ? "NODE_VERSION=24.21.0" : line));

/** Per-STUB_MODE image env — always the five baked names, `shadow-declared` also bakes GH_APP_ID. */
const IMAGE_ENV_BY_MODE: Record<string, string[]> = {
  "shadow-declared": [...IMAGE_ENV_LINES, "GH_APP_ID=image-baked-appid"],
};

function bashCaseEchoLines(byMode: Record<string, string[]>, defaultLines: string[]): string[] {
  const out = ['  case "$STUB_MODE" in'];
  for (const [mode, lines] of Object.entries(byMode)) {
    out.push(`    ${mode}) ${lines.map((l) => `echo "${l}"`).join("; ")} ;;`);
  }
  out.push(`    *) ${defaultLines.map((l) => `echo "${l}"`).join("; ")} ;;`);
  out.push("  esac");
  out.push('  echo ""'); // the {{println}} form's trailing empty element (rationale 5, bullet 3)
  return out;
}

/**
 * Write the `docker` and `az` stubs. `STUB_MODE` selects the branch — see CONTAINER_ENV_BY_MODE and
 * IMAGE_ENV_BY_MODE above for what each carries, plus:
 *   good              — pull succeeds; started image matches pulled
 *   pull-fail         — the pull is rejected for authentication
 *   wrong-image       — the started container's image id disagrees with the digest this run pulled
 *   tag-moved-in-wait — another recycle's pull moved the shared tag to a newer image during this run's wait
 *   no-container      — no container by this name exists yet (first-ever run)
 *   image-env-unknown — `docker image inspect` for the Config.Env format FAILS, so the
 *                        undeclared-variable check cannot run and must be SKIPPED, not assumed
 *                        clean and not treated as a refusal
 *   dead-pid-live-container — W1-T3611: the target container (`{{.Id}}`) and an inflight lock's
 *                        `host` both resolve to `376f1b205ffa`, which docker reports RUNNING, and
 *                        the in-container `/proc/<pid>` probe reports the lock's pid ABSENT
 *   live-pid-live-container — same host/target match as above, but the `/proc/<pid>` probe reports
 *                        the pid PRESENT — the recycle must still refuse
 */
function writeStubs(dir: string): void {
  const docker = [
    "#!/usr/bin/env bash",
    'rec() { printf "%s" "docker" >> "$STUB_REC/calls"; for a in "$@"; do a="${a//$\'\\n\'/ }"; printf "\\t%s" "$a" >> "$STUB_REC/calls"; done; printf "\\n" >> "$STUB_REC/calls"; }',
    'rec "$@"',
    'case "$1" in',
    '  ps) if [ "${FIXTURE_LAUNCHER_RUNNING:-}" = 1 ] && [ "${2:-}" = -q ] && [ "${3:-}" = -f ]; then echo fixture-id; fi; exit 0 ;;',
    '  context) case "$STUB_MODE" in private-remote) echo "ssh://unqualified.example.invalid" ;; *) echo "unix:///fixture/docker.sock" ;; esac; exit 0 ;;',
    "  image)",
    '    if [ "$2" = "inspect" ]; then',
    "      shift 2",
    '      fmt=""',
    '      if [ "$1" = "--format" ]; then fmt="$2"; shift 2; fi',
    '      case "$fmt" in',
    "        *Config.Env*)",
    '          case "$STUB_MODE" in image-env-unknown) exit 1 ;; esac',
    // tag-moved: another instance's pull has re-pointed the shared tag at a newer base, so the TAG
    // resolves to a different NODE_VERSION than the image this container was created from.
    `          case "$STUB_MODE:$1" in tag-moved:test-registry/remudero:old) ${TAG_MOVED_IMAGE_ENV.map((l) => `echo "${l}"`).join("; ")}; echo ""; exit 0 ;; esac`,
    ...bashCaseEchoLines(IMAGE_ENV_BY_MODE, IMAGE_ENV_LINES).map((l) => `  ${l}`),
    "          exit 0 ;;",
    "        *) echo \"sha256:PULLEDID\"; exit 0 ;;",
    "      esac",
    "    fi",
    "    exit 0 ;;",
    "  inspect)",
    "    shift",
    '    fmt=""',
    '    if [ "$1" = "--format" ]; then fmt="$2"; shift 2; fi',
    '    if [ -z "$fmt" ]; then',
    '      case "$STUB_MODE" in no-container) exit 1 ;; *) exit 0 ;; esac',
    "    fi",
    '    case "$fmt" in',
    "      *Mounts*)",
    '        if [ "${STUB_SELECTED_INSPECT_FAILURE:-0}" = 1 ]; then case "$fmt" in *Type*) exit 1 ;; esac; fi',
    "        printf '%s\\t%s\\ttrue\\n' \"$RMD_STATE_DIR\" /home/node/Remudero",
    "        printf '%s\\t%s\\ttrue\\n' \"$RMD_CLAUDE_DIR\" /home/node/.claude",
    '        if [ -d "${RMD_CODEX_DIR:-}" ]; then printf \'%s\\t%s\\ttrue\\n\' "$RMD_CODEX_DIR" /home/node/.codex; fi',
    '        if [ -d "${RMD_CONTAINER_CONFIG_DIR:-}" ]; then printf \'%s\\t%s\\ttrue\\n\' "$RMD_CONTAINER_CONFIG_DIR" /home/node/.config/remudero; fi',
    '        if [ -n "${STUB_EXTRA_MOUNTS:-}" ]; then printf \'%s\\n\' "$STUB_EXTRA_MOUNTS"; fi',
    '        if [ "$STUB_MODE" = private-good ] || [ "${STUB_SELECTED_MOUNT:-0}" = 1 ]; then if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ]; then selected_registry="$RMD_SELECTED_INSTANCE_REGISTRY"; elif [ -n "${STUB_SELECTED_SOURCE:-}" ]; then selected_registry="$STUB_SELECTED_SOURCE"; else selected_registry="$RMD_INSTANCE_REGISTRY"; fi; case "$fmt" in *.Type*) printf \'%s\\t%s\\t%s\\t%s\\n\' "$selected_registry" /home/node/.config/remudero/selected-registry.yaml "${STUB_SELECTED_RW:-false}" "${STUB_SELECTED_TYPE:-bind}" ;; *) printf \'%s\\t%s\\tfalse\\n\' "$selected_registry" /home/node/.config/remudero/selected-registry.yaml ;; esac; fi',
    "        exit 0 ;;",
    "      *Config.Image*)",
    '        echo "test-registry/remudero:old"',
    "        exit 0 ;;",
    "      *Config.Env*)",
    '        if [ -n "${STUB_PREVIOUS_ENV:-}" ]; then cat "$STUB_PREVIOUS_ENV"; exit 0; fi',
    ...bashCaseEchoLines(CONTAINER_ENV_BY_MODE, containerEnvLines()).map((l) => `  ${l}`),
    "        exit 0 ;;",
    "      *.Image}}*)",
    '        case "$STUB_MODE" in wrong-image) echo "sha256:WRONGID" ;; tag-moved-in-wait) cat "$STUB_REC/started-image" 2>/dev/null || echo "sha256:OLDID" ;; *) echo "sha256:PULLEDID" ;; esac',
    "        exit 0 ;;",
    '      "{{.Id}}")',
    // W1-T3611: the RUNNING target container's own resolved id, read once per reclaim sweep. Only
    // the two dead/live-pid-in-live-container modes below give this a value; every other mode's
    // call (there are none today, but a future one must not silently start matching) gets nothing,
    // exactly as this format got nothing before this task.
    '        case "$STUB_MODE" in',
    '          dead-pid-live-container|live-pid-live-container) echo "376f1b205ffa" ;;',
    "        esac",
    "        exit 0 ;;",
    '      "{{.State.Running}}")',
    // Only the fixed host these two modes' lock fixtures name is ever reported running — every
    // other host this suite ever probes (5efb86ede91b, b79658d95089, ...) gets nothing, matching
    // this format's behaviour before this task (docker inspect succeeds, prints nothing).
    '        case "$STUB_MODE" in',
    '          dead-pid-live-container|live-pid-live-container) [ "$1" = "376f1b205ffa" ] && echo true ;;',
    '          private-*) echo true ;;',
    "        esac",
    "        exit 0 ;;",
    '      *NetworkSettings.Networks*) echo yes; exit 0 ;;',
    "    esac",
    "    exit 0 ;;",
    "  pull)",
    '    if [ "$STUB_MODE" = private-revised ]; then if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ]; then printf "\\n# changed after capture\\n" >> "$RMD_SELECTED_INSTANCE_REGISTRY"; else printf "\\n# changed after capture\\n" >> "$RMD_INSTANCE_REGISTRY"; fi; fi',
    '    case "$STUB_MODE" in',
    '      pull-fail) echo "unauthorized: authentication required" >&2; exit 1 ;;',
    "    esac",
    '    echo "Status: Downloaded newer image"; exit 0 ;;',
    '  logs) echo "listening on http://0.0.0.0:4317"; exit 0 ;;',
    "  exec)",
    "    shift",
    '    while [ $# -gt 0 ] && [ "${1#-}" != "$1" ]; do shift; done',
    "    shift 2>/dev/null || true",
    '    case "$1" in',
    "      ps)",
    '        case "$STUB_MODE" in',
    '          hung-fixrung)  echo "  363439    8970 /usr/local/bin/claude --output-format stream-json --settings /home/node/Remudero/tmp/sweep-fix-settings-W1-T446-1787173796831.json" ;;',
    '          busy-fixrung)  echo "  363439     600 /usr/local/bin/claude --output-format stream-json --settings /home/node/Remudero/tmp/sweep-fix-settings-W1-T446-1787173796831.json" ;;',
    '          busy-codex-fixrung) echo "  363440     600 /usr/local/bin/codex exec --json --ignore-user-config --sandbox workspace-write -C /home/node/Remudero/worktrees/sweep-W1-T446-1787173796831 -" ;;',
    '          live-retro) echo "  363441    8970 /usr/local/bin/node --max-old-space-size=1792 --import tsx /home/node/Remudero/remudero/src/run-task.ts retro" ;;',
    '          retro-then-exits)',
    '            if [ ! -f "$STUB_REC/retro-seen" ]; then',
    '              touch "$STUB_REC/retro-seen"',
    '              echo "  363441     600 /usr/local/bin/node --max-old-space-size=1792 --import tsx /home/node/Remudero/remudero/src/run-task.ts retro"',
    '            fi ;;',
    '          hung-plus-dispatch)',
    '            echo "  363439    8970 /usr/local/bin/claude --output-format stream-json --settings /home/node/Remudero/tmp/sweep-fix-settings-W1-T446-1787173796831.json"',
    '            echo "  501122     600 /usr/local/bin/claude --output-format stream-json --settings /home/node/Remudero/tmp/run-settings-W1-T999-1787173796831.json" ;;',
    "        esac",
    "        exit 0 ;;",
    "      sh)",
    // W1-T3611's `/proc/<pid>` probe: `docker exec "${host}" sh -c "[ -e /proc/${pid} ] && ..."`.
    // The stub never actually inspects a `/proc` — it answers straight off STUB_MODE, same as the
    // `ps)` branch just above answers off STUB_MODE rather than a real process table.
    '        case "$STUB_MODE" in',
    '          dead-pid-live-container) echo "ABSENT" ;;',
    '          live-pid-live-container) echo "PRESENT" ;;',
    "        esac",
    "        exit 0 ;;",
    "    esac",
    "    exit 0 ;;",
    // W1-T4197: this mode models an operator replacing the recycle's PAUSE with their own mid-run.
    '  stop) [ "$STUB_MODE" = pause-swapped ] && printf \'%s\' \'{"reason":"operator hold","requestedAt":"2026-10-01T00:00:00.000Z"}\' > "$RMD_STATE_DIR/state/PAUSE"; if [ "$STUB_MODE" = private-final-revised ]; then if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ]; then printf "\\n# revised after qualification\\n" >> "$RMD_SELECTED_INSTANCE_REGISTRY"; else printf "\\n# revised after qualification\\n" >> "$RMD_INSTANCE_REGISTRY"; fi; fi; exit 0 ;;',
    // tag-moved-in-wait: a newer image took the tag after this run's pull, so only a launch by id gets the pulled image.
    '  run) if [ "$STUB_MODE" = tag-moved-in-wait ]; then case " $* " in *" sha256:PULLEDID ./bin/rmd "*) echo "sha256:PULLEDID" ;; *) echo "sha256:NEWERID" ;; esac > "$STUB_REC/started-image"; fi',
    '    case "$*" in *selected-registry-capability-*)',
    '    case "$STUB_MODE" in private-old-image|private-probe-fail) exit 2 ;; private-marker-only) echo selected-registry-capability-v1; exit 0 ;; esac',
    '    if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ]; then source_file="$RMD_SELECTED_INSTANCE_REGISTRY"; else source_file="$RMD_INSTANCE_REGISTRY"; fi',
    '    case "$STUB_MODE" in private-alias|private-replaced|private-lost-binding) cp "$source_file" "$STUB_REC/same-bytes.yaml"; source_file="$STUB_REC/same-bytes.yaml" ;; esac',
    '    if [ "$STUB_MODE" = private-replaced ]; then mv "$source_file" "$RMD_INSTANCE_REGISTRY"; source_file="$RMD_INSTANCE_REGISTRY"; fi',
    '    code="${!#}"',
    '    while [ "$#" -gt 0 ]; do if [ "$1" = -e ]; then shift; case "$1" in RMD_INSTANCE_*|RMD_SELECTED_INSTANCE_REGISTRY) export "$1" ;; esac; fi; shift; done',
    '    export RMD_SELECTED_INSTANCE_REGISTRY="$source_file"',
    '    if [ "$STUB_MODE" = private-lost-binding ]; then unset RMD_INSTANCE_REGISTRY_FILE_BINDING; fi',
    '    cd "$STUB_READER_ROOT" || exit 2',
    '    exec node --import tsx --import ./test/setup/tmp-hygiene.ts --input-type=module -e "$code"',
    '    ;; esac; exit 0 ;;',
    '  rm) [ "$STUB_MODE" = rm-hang ] && sleep 10; exit 0 ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");

  const az = [
    "#!/usr/bin/env bash",
    'printf "%s" "az" >> "$STUB_REC/calls"; for a in "$@"; do printf "\\t%s" "$a" >> "$STUB_REC/calls"; done; printf "\\n" >> "$STUB_REC/calls"',
    '[ "$STUB_MODE" = auth-fail ] && { echo "AADSTS700082: refresh token expired" >&2; exit 1; }',
    "exit 0",
    "",
  ].join("\n");

  writeFileSync(join(dir, "docker"), docker, { mode: 0o755 });
  writeFileSync(join(dir, "az"), az, { mode: 0o755 });
  chmodSync(join(dir, "docker"), 0o755);
  chmodSync(join(dir, "az"), 0o755);
}

interface RunOpts {
  scriptPath?: string;
  args?: string[];
  stateDir?: string;
  extraEnv?: Record<string, string>;
  instanceRoot?: string;
  shellPath?: string;
  pathTail?: string;
  unsetDockerHost?: boolean;
  unselectedRegistry?: boolean;
  forbidHostEffects?: boolean;
}

test("selected shell shadow reaches real lifecycle and heartbeat consumers: recycler preserves actual child argv", async t => {
  const { registryShellFixture } = await import("#test/helpers/registry-shell-fixture.js");
  const f = registryShellFixture(t), pin = f.capture();
  const legacy = runRecycle("good");
  // W1-T10573 (#15532) made RMD_INSTANCE_REGISTRY the ACTIVE selection; the legacy control is its genuine absence.
  const selected = runRecycle("good", { args: ["--selected-registry-shadow", f.session], unselectedRegistry: true,
    extraEnv: { HOME: f.env.HOME!, RMD_SCRATCH: "off" } });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(selected.status, legacy.status, selected.stderr);
  const launched = (run: Run) => run.calls.filter(c => c.bin === "docker" && c.argv[0] === "run")
    .map(c => c.argv.map(a => a.replace(/recycle-state-[^/\s:]+/g, "recycle-state-FIXTURE")
      .replace(/recycle-rec-[^/\s:]+/g, "recycle-rec-FIXTURE")));
  assert.ok(launched(selected).length > 0, "actual recycler must launch its replacement child");
  assert.deepEqual(launched(selected), launched(legacy));
  assert.ok(f.rows().some(r => r.action === "recycle" && r.selected_outcome === "would-refuse"));
  assert.ok(!JSON.stringify(selected.calls).includes(f.session));
  assert.equal(createHash("sha256").update(readFileSync(f.session)).digest("hex"), pin);
});

test("selected shell shadow reaches real lifecycle and heartbeat consumers: generated watchdog invokes the real recycler", async t => {
  const { registryShellFixture } = await import("#test/helpers/registry-shell-fixture.js");
  const f = registryShellFixture(t), pin = f.capture();
  // W1-T10573 (#15532) makes RMD_INSTANCE_REGISTRY the ACTIVE selection, and the generated launcher forwards whatever
  // it was installed with. An unselected host installs with it genuinely absent; the shadow session is the candidate.
  const installed = f.run(join(REPO_ROOT, "deploy/install-host-units.sh"), ["--install", "--selected-registry-shadow", f.session],
    { RMD_INSTANCE_REGISTRY: undefined });
  assert.equal(installed.status, 0, installed.stderr);
  mkdirSync(join(f.state, "remudero/bin"));
  writeFileSync(join(f.state, "remudero/bin/rmd"), '#!/bin/sh\nprintf \'%s\\n\' \'{"state":"FROZEN","action":"recycle","progressAgeMs":900000}\'\n', { mode: 0o700 });
  const run = runRecycle("good", { scriptPath: join(f.output, "launcher"), stateDir: f.state,
    pathTail: f.env.PATH, unselectedRegistry: true, extraEnv: {
      HOME: f.env.HOME!, TMPDIR: f.root, FIXTURE_LAUNCHER_RUNNING: "1",
      FIXTURE_CALLS: f.env.FIXTURE_CALLS!, FIXTURE_UID: f.env.FIXTURE_UID!,
      FIXTURE_PAYLOAD: f.payload, FIXTURE_SELECTED: f.selected,
      RMD_UNIT_DIR: f.env.RMD_UNIT_DIR!, RMD_BIN_DIR: f.env.RMD_BIN_DIR!,
      RMD_LAUNCHER_PATH: f.env.RMD_LAUNCHER_PATH!, RMD_SYSTEMCTL_CMD: f.env.RMD_SYSTEMCTL_CMD!,
      RMD_MEMINFO_PATH: f.env.RMD_MEMINFO_PATH!, RMD_MEMINFO: f.env.RMD_MEMINFO!,
      RMD_SCRATCH: "off", RMD_SCRATCH_CHECKOUTS: "off",
    } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /progress-watchdog -- FROZEN/);
  assert.match(run.stdout, /recycling remudero-daemon via/);
  assert.ok(f.rows().some(r => r.action === "recycle"), "the actual generated recycler child observes its inherited binding");
  assert.ok(run.calls.some(c => c.bin === "docker" && c.argv[0] === "run"), "the actual recycler reaches the replacement effect");
  assert.ok(!JSON.stringify(run.calls).includes(f.session), "no private session goes to container transports");
  assert.equal(createHash("sha256").update(readFileSync(f.session)).digest("hex"), pin);
});

/** A 64 GiB fixture host: every fleet floor fits its shared budget, so the policy records no overcommit. */
function recycleFixtureMeminfo(dir: string): string {
  const path = join(dir, "meminfo");
  writeFileSync(path, "MemTotal:       67108864 kB\n");
  return path;
}

function runRecycle(mode: string, opts: RunOpts = {}): Run {
  if (opts.scriptPath && dirname(opts.scriptPath) !== dirname(SCRIPT)) cpSync(join(REPO_ROOT, "deploy", "acr-login.sh"), join(dirname(opts.scriptPath), "acr-login.sh"));
  const dir = mkdtempSync(join(tmpdir(), "recycle-stub-"));
  const rec = mkdtempSync(join(tmpdir(), "recycle-rec-"));
  const state = opts.stateDir ?? mkdtempSync(join(tmpdir(), "recycle-state-"));
  const providerRuntime = join(rec, "provider-runtime");
  mkdirSync(providerRuntime);
  const claudeDir = join(providerRuntime, "claude");
  mkdirSync(claudeDir);
  const containerConfigDir = join(providerRuntime, "container-config");
  mkdirSync(containerConfigDir);
  writeFileSync(
    join(containerConfigDir, "config.json"),
    JSON.stringify({ workerProviders: { enabled: ["openweight"], cashFallbackWhenBlocked: true }, dailyCapUsd: 25 }),
  );
  // W1-T3728: successful recycle fixtures model the host-only durable Azure key, never a
  // container-config path. The mode is material: the production recycler refuses 0644.
  const cashKeyPath = join(providerRuntime, "openweight-api-key");
  const durableCashKey = "durable-openweight-key-fixture-5c82a1";
  writeFileSync(cashKeyPath, `${durableCashKey}\n`, { mode: 0o600 });
  chmodSync(cashKeyPath, 0o600);
  writeStubs(dir);
  if (opts.forbidHostEffects) for (const bin of ["git", "systemctl", "sudo", "install-host-units.sh"]) {
    writeFileSync(join(dir, bin), '#!/usr/bin/env bash\nprintf "forbidden\\t%s\\n" "$0" >> "$STUB_REC/calls"\nexit 97\n', { mode: 0o755 });
  }
  const github = opts.forbidHostEffects ? ghShim([{ when: "", exit: 97 }]) : undefined;
  let r;
  try {
    r = spawnSync(opts.shellPath ?? "bash", [opts.scriptPath ?? SCRIPT, ...(opts.args ?? [])], {
      encoding: "utf8",
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: `${dir}:${github ? `${github.dir}:` : ""}${opts.pathTail ?? process.env.PATH ?? ""}`,
        STUB_REC: rec,
        STUB_MODE: mode,
        STUB_READER_ROOT: REPO_ROOT,
        RMD_STATE_DIR: state,
        RMD_CLAUDE_DIR: claudeDir,
        RMD_CODEX_DIR: join(providerRuntime, "absent-codex"),
        RMD_CONTAINER_CONFIG_DIR: containerConfigDir,
        RMD_RECYCLE_WAIT_S: "1",
        RMD_RECYCLE_POLL_S: "1",
        // W1-T2555: this suite drives docker orchestration (stop/rm/run, locks, drift), never the
        // STATE_DIR-is-a-checkout predicate itself — that predicate has its own dedicated suite,
        // test/a-recycle-refuses-a-state-dir-that-is-not-a-checkout.test.ts. Every fixture directory
        // here is a fresh mkdtemp with no state/ or remudero/.git inside it, so without this opt-in
        // every test below would now hit the NEW refusal before reaching the behaviour it means to
        // exercise. Passing it here is the "operator's own word" the new check requires — this suite
        // is intentionally always running the first-boot path.
        RMD_RECYCLE_FIRST_BOOT: "1",
        GH_TOKEN: "",
        // App auth is a CREDENTIAL as of this PR, and these fixtures spread `...process.env`, so an
        // ambient `GH_APP_*` trio makes the script stop refusing and exit 0 — silently converting
        // every negative control below into a vacuous pass. The daemon container really does carry
        // all three, which is where the reviewer executes proofs: MEASURED there, this suite went
        // 26/26 on main to 25/26 on this branch, and the checkout suite 12/12 to 11/12, while both
        // stayed green on a host and on CI (neither sets them). Neutralise them exactly as GH_TOKEN
        // above already is, so the credential inputs are the fixture's to state, never the runner's.
        GH_APP_ID: "",
        GH_APP_INSTALLATION_ID: "",
        GH_APP_PRIVATE_KEY_PATH: "",
        RMD_OPENWEIGHT_API_KEY_PATH: cashKeyPath,
        // Points at a path that (almost certainly) does not exist, so section 1's guard does not fire
        // merely because the TEST RUNNER itself is sandboxed inside a container — that is a fact about
        // this suite's own environment, not about the script under test. The dedicated guard test below
        // overrides this deliberately to point at a real file.
        RMD_RECYCLE_DOCKERENV_PATH: join(tmpdir(), "recycle-container-test-no-such-dockerenv-marker"),
        // W1-T11130: the memory policy reads the host's MemTotal. Pinned to a roomy fixture host so a
        // recycle here never depends on the runner's real RAM: on Linux an overcommitted runner made the
        // policy append host.memory_max.overcommitted into this ledger (the Mac has no /proc/meminfo).
        RMD_MEMINFO_PATH: recycleFixtureMeminfo(dir),
        ...opts.extraEnv,
        ...(opts.unsetDockerHost ? { DOCKER_HOST: undefined } : {}),
        ...(opts.unselectedRegistry ? { RMD_INSTANCE_REGISTRY: undefined, RMD_SELECTED_INSTANCE_REGISTRY: undefined, RMD_INSTANCE_REGISTRY_DIGEST: undefined,
          RMD_INSTANCE_REGISTRY_LAUNCH_BINDING: undefined } : {}),
      },
    });
    assert.deepEqual(github?.calls() ?? [], [], "unexpected GitHub invocation in a host-effect-free fixture");
  } finally {
    if (github) rmSync(github.dir, { recursive: true, force: true });
  }
  let calls: Call[] = [];
  try {
    calls = readFileSync(join(rec, "calls"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [bin, ...argv] = l.split("\t");
        return { bin, argv };
      });
  } catch {
    calls = [];
  }
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", calls, fixtureRecordingDir: rec, fixtureStubDir: dir };
}

const isPull = (c: Call) => c.bin === "docker" && c.argv[0] === "pull";
const isStop = (c: Call) => c.bin === "docker" && c.argv[0] === "stop";
const isRm = (c: Call) => c.bin === "docker" && c.argv[0] === "rm";
const isRun = (c: Call) => c.bin === "docker" && c.argv[0] === "run";

test("selected registry shared launcher import defines guards without running a recycle", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}registry-library-`));
  const scriptPath = join(root, "import.sh");
  try {
    writeFileSync(scriptPath, `source ${JSON.stringify(SCRIPT)}\ndeclare -F selected_registry_init\n`);
    const result = runRecycle("good", { scriptPath });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [], "importing the shared guard must not inspect or mutate a live transport");
    assert.match(result.stdout, /selected_registry_init/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("selected private recycler refuses unknown input before any transport or public fallback", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}private-recycle-binding-`));
  const scriptPath = join(root, "deploy", "recycle-container.sh"), prior = process.env.RMD_INSTANCE_REGISTRY,
    priorSelected = process.env.RMD_SELECTED_INSTANCE_REGISTRY;
  try {
    for (const dir of ["deploy", ".remudero", "state", "claude", "codex", "config"]) mkdirSync(join(root, dir));
    writeFileSync(scriptPath, readFileSync(SCRIPT));
    writeFileSync(join(root, "config", "config.json"), JSON.stringify({ workerProviders: { enabled: ["openweight"], cashFallbackWhenBlocked: true }, dailyCapUsd: 25 }));
    writeFileSync(join(root, ".remudero", "daemon-instances.yaml"), ["instances:", "  fixture:",
      "    repo: remudero", "    github_repo: owner/remudero", `    state_dir: ${join(root, "state")}`,
      "    container_name: remudero-fixture", "    image: test-registry.azurecr.io/remudero:latest",
      `    claude_dir: ${join(root, "claude")}`, `    codex_dir: ${join(root, "codex")}`,
      `    container_config_dir: ${join(root, "config")}`, ""].join("\n"));
    delete process.env.RMD_INSTANCE_REGISTRY;
    delete process.env.RMD_SELECTED_INSTANCE_REGISTRY;
    const opts = { scriptPath, args: ["--instance", "fixture"], stateDir: join(root, "state") };
    const control = runRecycle("good", opts);
    assert.equal(control.status, 0, control.stderr);
    assert.ok(control.calls.some(isRun), "healthy unselected public input must reach the contained Docker transport");
    const fragment = join(root, "fragment.yaml");
    writeFileSync(fragment, "  fixture:\n    repo: remudero\n");
    for (const selected of ["", "relative.yaml", join(root, "missing.yaml"), fragment]) {
      const result = runRecycle("good", { ...opts, extraEnv: { RMD_INSTANCE_REGISTRY: selected } });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /selected registry unavailable/);
      assert.deepEqual(result.calls, [], "unknown selection must not consult or mutate Docker/Azure state");
    }
    const legacyCatalog = join(root, ".remudero", "daemon-instances.yaml");
    for (const selected of ["", "relative.yaml", join(root, "missing-selected.yaml"), fragment]) {
      const result = runRecycle("good", { ...opts, extraEnv: { RMD_INSTANCE_REGISTRY: legacyCatalog, RMD_SELECTED_INSTANCE_REGISTRY: selected } });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /selected registry unavailable/);
      assert.deepEqual(result.calls, [], "an invalid explicit selection cannot fall back to a valid legacy catalog");
    }
  } finally {
    if (prior === undefined) delete process.env.RMD_INSTANCE_REGISTRY; else process.env.RMD_INSTANCE_REGISTRY = prior;
    if (priorSelected === undefined) delete process.env.RMD_SELECTED_INSTANCE_REGISTRY; else process.env.RMD_SELECTED_INSTANCE_REGISTRY = priorSelected;
    rmSync(root, { recursive: true, force: true });
  }
});

// ── ACCEPTANCE 1: no captured credential refuses before mutating anything ───────────────────────

function privateRecyclerFixture(extra: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selected-launch-`));
  for (const dir of ["state", "claude", "codex", "config"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "config/config.json"), JSON.stringify({ workerProviders: { enabled: ["openweight"], cashFallbackWhenBlocked: true }, dailyCapUsd: 25 }));
  const selectedFile = join(root, "private.yaml");
  writeFileSync(selectedFile, ["instances:", "  fixture:", "    repo: remudero", "    github_repo: owner/remudero", "    mode: shadow",
    `    state_dir: ${join(root, "state")}`, "    container_name: remudero-private-fixture", "    image: test-registry.azurecr.io/remudero:latest",
    `    claude_dir: ${join(root, "claude")}`, `    codex_dir: ${join(root, "codex")}`, `    container_config_dir: ${join(root, "config")}`,
    ...extra.map(field => `    ${field}`), ""].join("\n"), { mode: 0o600 });
  const selected = realpathSync(selectedFile);
  const runs: Run[] = [];
  return { root, selected, run(mode: string, serve = false, extraEnv: Record<string, string> = {}, dryRun = false) {
    const result = runRecycle(mode, { ...(serve ? { scriptPath: join(REPO_ROOT, "deploy/serve-container.sh") } : {}),
      args: ["--instance", "fixture", ...(serve ? ["--replace"] : []), ...(dryRun ? ["--dry-run"] : [])], stateDir: join(root, "state"), unsetDockerHost: true,
      forbidHostEffects: true,
      extraEnv: { RMD_INSTANCE_REGISTRY: selected, RMD_RECYCLE_HOST_LOCK: join(root, "own-recycle.lock"),
        ...(serve ? { RMD_SERVE_DOCKERENV_PATH: join(root, "no-container-marker"), RMD_SERVE_PORT: "4317",
          RMD_SERVE_REPO_DIR: join(root, "serve-repo"), RMD_SERVE_BANNER_WAIT_S: "1", RMD_SERVE_BANNER_POLL_S: "1",
          GH_TOKEN: "private-fixture-not-a-token", RMD_SERVE_REPLACE_ADMISSION: "" } : {}), ...extraEnv } });
    runs.push(result); return result;
  }, cleanup() {
    for (const run of runs) for (const path of [run.fixtureRecordingDir, run.fixtureStubDir]) rmSync(path, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  } };
}


/**
 * W1-T13232. The selected file's launch packet as the recycle script's own node reads it. Its file binding hashes
 * the file's stat times, and a clock sweep moves this process's file clock (scripts/clock-shift.mjs) but never a
 * child's, so an in-process read expects a binding no launch can carry. A child reads the host's file clock.
 */
function hostLaunchPacket(selected: string, instanceName = "fixture"): string {
  const code = 'const m = await import("#src/lib/instance-registry-selection.js");'
    + " process.stdout.write(await m.withInstanceRegistryRuntime(() => m.trustedInstanceRegistryLaunchPacket(),"
    + " { envPath: process.argv[1], instanceName: process.argv[2] }));";
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, selected, instanceName],
    { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^rmd-private-registry-v1\n/, "the host reader returns a launch packet");
  return r.stdout;
}


test("selected shell shadow coexists with the active selection: the recycler's launch is unchanged and still observed", () => {
  const fixture = privateRecyclerFixture();
  const session = join(fixture.root, "session.json");
  try {
    const captured = spawnSync(process.execPath, ["--import", join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs"),
      join(REPO_ROOT, "src/lib/child-entry-argv.ts"), "--selected-registry-shadow", REPO_ROOT, "--shadow", "--capture",
      "--session", session, "--registry", fixture.selected], { env: { ...process.env, RMD_INSTANCE_REGISTRY: undefined }, encoding: "utf8" });
    assert.equal(captured.status, 0, captured.stderr);
    const opts = (shadow: boolean): RunOpts => ({ args: ["--instance", "fixture", ...(shadow ? ["--selected-registry-shadow", session] : [])],
      stateDir: join(fixture.root, "state"), unsetDockerHost: true, forbidHostEffects: true,
      extraEnv: { RMD_INSTANCE_REGISTRY: fixture.selected, RMD_RECYCLE_HOST_LOCK: join(fixture.root, "own-recycle.lock") } });
    const active = runRecycle("private-good", opts(false));
    const shadowed = runRecycle("private-good", opts(true));
    for (const run of [active, shadowed]) for (const dir of [run.fixtureRecordingDir, run.fixtureStubDir]) rmSync(dir, { recursive: true, force: true });
    assert.equal(active.status, 0, active.stderr);
    assert.equal(shadowed.status, active.status, shadowed.stderr);
    const launches = (run: Run) => run.calls.filter(c => isRun(c) && c.argv.includes("-d")).map(c => c.argv.join(" "));
    assert.ok(launches(active).length > 0, "the active selection reaches its real final launch");
    assert.deepEqual(launches(shadowed), launches(active), "the shadow never changes the active selection's launch");
    const rows = readFileSync(session + ".observations", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(rows.some(row => row.action === "recycle" && row.target_instance === "fixture"), "the recycler under an active selection still observes");
    assert.ok(rows.every(row => row.publication_permission === "not-granted"));
    assert.ok(!JSON.stringify(shadowed.calls).includes(session), "no private session reaches a container transport");
  } finally { fixture.cleanup(); }
});

test("private registry selection reaches real host and daemon readers: recorded readonly mount and image reader", async () => {
  const fixture = privateRecyclerFixture();
  try {
    const result = fixture.run("private-good");
    assert.equal(result.status, 0, result.stderr);
    const probe = result.calls.findIndex(c => isRun(c) && c.argv.some(a => a.includes("selected-registry-capability-")));
    const stop = result.calls.findIndex(isStop);
    assert.ok(probe >= 0 && stop > probe, "a healthy contained image-reader control must precede any stop");
    const launch = result.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    assert.ok(launch, "the positive control reaches the actual final launch argument assembly");
    assert.ok(launch.argv.includes(`type=bind,src=${fixture.selected},dst=/home/node/.config/remudero/selected-registry.yaml,readonly`));
    assert.ok(launch.argv.includes("RMD_SELECTED_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml"));
    assert.ok(launch.argv.includes("RMD_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml"), "old-only callers preserve the in-container alias");
    assert.ok(launch.argv.some(a => /^RMD_INSTANCE_REGISTRY_DIGEST=[a-f0-9]{64}$/.test(a)));
    const packet = hostLaunchPacket(fixture.selected);
    assert.ok(launch.argv.includes(`RMD_INSTANCE_REGISTRY_FILE_BINDING=${packet.split("\n")[4]}`),
      "the daemon adoption receives the original physical identity, not just equal bytes");
    assert.equal(launch.argv.includes(`type=bind,src=${fixture.root},dst=/home/node/.config/remudero/selected-registry.yaml,readonly`), false);
  } finally { fixture.cleanup(); }
});

test("W1-T11431: a bare recycle of a selected container refuses before replacement instead of dropping its private mount", () => {
  const run = runRecycle("good", { unselectedRegistry: true, extraEnv: {
    STUB_EXTRA_MOUNTS: "/srv/fixture/private.yaml\t/home/node/.config/remudero/selected-registry.yaml\tfalse" } });
  assert.notEqual(run.status, 0, `a bare recycle replaced a selected container: ${run.stderr}`);
  assert.match(run.stderr, /selected registry/i);
  assert.equal(run.calls.some(c => isRun(c) && c.argv.includes("-d")), false, "no replacement container was launched");
  assert.equal(run.calls.some(isStop), false, "the selected container was never stopped");
});

test("W1-T11431: an unselected launch never passes an empty registry name, which would read as an invalid selection", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}unselected-launch-`));
  try {
    const previousEnv = join(dir, "previous-env");
    writeFileSync(previousEnv, "GH_TOKEN=fixture-not-a-token\nRMD_RESTART_THROTTLE_S=60\n");
    const run = runRecycle("good", { unselectedRegistry: true, extraEnv: { STUB_PREVIOUS_ENV: previousEnv } });
    assert.equal(run.status, 0, run.stderr);
    const launch = run.calls.find(c => isRun(c) && c.argv.includes("-d"))!;
    assert.ok(launch, "the positive control reaches the final launch");
    assert.deepEqual(launch.argv.filter(a => a.startsWith("RMD_INSTANCE_REGISTRY") || a.startsWith("RMD_SELECTED_INSTANCE_REGISTRY")), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A copied install whose legacy catalog names the instance, so a bare recycle reaches its running container. */
function bareSelectedInstall() {
  const fixture = privateRecyclerFixture();
  mkdirSync(join(fixture.root, "deploy"));
  mkdirSync(join(fixture.root, ".remudero"));
  // A fixed list of the scripts the recycler sources, so the suite names its fixtures rather than walking deploy/.
  for (const name of ["acr-login.sh", "app-private-key-mount.sh", "claude-directory.sh", "codex-sessions-mount.sh", "recycle-actions.sh", "recycle-container.sh", "release-orphan-recycle-pause.sh", "resource-policy.sh", "runtime-env-vars.sh", "scratch-mounts.sh"]) copyFileSync(join(REPO_ROOT, "deploy", name), join(fixture.root, "deploy", name));
  for (const name of ["src", "node_modules", "package.json", "tsconfig.json"]) symlinkSync(join(REPO_ROOT, name), join(fixture.root, name));
  writeFileSync(join(fixture.root, ".remudero", "daemon-instances.yaml"), readFileSync(fixture.selected));
  const bare = (mode: string, args: string[] = [], extraEnv: Record<string, string> = {}) => runRecycle(mode, {
    scriptPath: join(fixture.root, "deploy", "recycle-container.sh"), args: ["--instance", "fixture", ...args],
    stateDir: join(fixture.root, "state"), unsetDockerHost: true, forbidHostEffects: true,
    unselectedRegistry: extraEnv.RMD_SELECTED_INSTANCE_REGISTRY === undefined,
    extraEnv: { RMD_RECYCLE_HOST_LOCK: join(fixture.root, "own-recycle.lock"), STUB_SELECTED_SOURCE: fixture.selected, ...extraEnv } });
  return { ...fixture, bare };
}

test("W1-T11454 criterion 1: a bare recycle of a selected container keeps its qualified mount and digest, and an unqualified mount refuses before mutation", () => {
  const fixture = bareSelectedInstall();
  try {
    const kept = fixture.bare("private-good");
    assert.equal(kept.status, 0, kept.stderr);
    const launch = kept.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    assert.ok(launch.argv.includes(`type=bind,src=${fixture.selected},dst=/home/node/.config/remudero/selected-registry.yaml,readonly`));
    assert.ok(launch.argv.includes("RMD_SELECTED_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml"));
    assert.ok(launch.argv.some(a => /^RMD_INSTANCE_REGISTRY_DIGEST=[a-f0-9]{64}$/.test(a)));
    assert.equal(`${kept.stdout}${kept.stderr}`.includes(fixture.selected), false, "the source path is withheld from diagnostics");
    for (const extraEnv of [{ STUB_SELECTED_RW: "true" }, { STUB_SELECTED_TYPE: "volume" }, { STUB_SELECTED_SOURCE: "relative/private.yaml" },
      { STUB_SELECTED_SOURCE: join(fixture.root, "missing.yaml") }] as Record<string, string>[]) {
      const refused = fixture.bare("private-good", [], extraEnv);
      assert.notEqual(refused.status, 0, JSON.stringify(extraEnv));
      assert.match(refused.stderr, /REFUSING|refusal\/failure/);
      assert.equal(refused.calls.some(isStop), false, "nothing stopped");
    }
    const unreadable = fixture.bare("private-good", [], { STUB_SELECTED_INSPECT_FAILURE: "1" });
    assert.notEqual(unreadable.status, 0, unreadable.stderr);
    assert.match(unreadable.stderr, /selected registry mounts .* unreadable/);
    assert.match(unreadable.stderr, /Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy\/recycle-container\.sh --instance fixture/);
    assert.equal(unreadable.calls.some(isStop), false, "a failed bounded Mounts read refuses before mutation");
    const orphan = join(fixture.root, "previous-env");
    writeFileSync(orphan, `GH_TOKEN=fixture-not-a-token\nRMD_INSTANCE_REGISTRY_DIGEST=${"a".repeat(64)}\n`);
    const refused = fixture.bare("good", [], { STUB_PREVIOUS_ENV: orphan });
    assert.notEqual(refused.status, 0, "selection state with no mount is never silently discarded");
    assert.match(refused.stderr, /no qualifying mount/);
    assert.match(refused.stderr, /Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy\/recycle-container\.sh --instance fixture.*--leave-selected-registry/);
    assert.equal(refused.calls.some(isStop), false);
    const invalid = fixture.bare("private-good", [], { RMD_SELECTED_INSTANCE_REGISTRY: join(fixture.root, "missing-selected.yaml") });
    assert.equal(invalid.status, 2, "an invalid explicit selection never falls back to the container");
    assert.equal(invalid.calls.some(isStop), false);
  } finally { fixture.cleanup(); }
});

test("W1-T11617 criterion 1: normal inheritance gets selection values from the mount and file reader, not Config.Env", () => {
  const source = readFileSync(join(REPO_ROOT, "deploy", "recycle-container.sh"), "utf8");
  const fixture = bareSelectedInstall();
  try {
    const control = fixture.bare("private-good");
    assert.equal(control.status, 0, control.stderr);
    const controlLaunch = control.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    const controlPacket = controlLaunch.argv.filter(a => /^RMD_(?:SELECTED_INSTANCE_REGISTRY|INSTANCE_REGISTRY_DIGEST|INSTANCE_REGISTRY_FILE_BINDING)=/.test(a));
    const envPath = join(fixture.root, "previous-env-with-untrusted-selection");
    const untrustedPath = join(fixture.root, "must-not-be-read-as-selection.yaml");
    const readMarker = join(fixture.root, "selection-env-read-marker");
    const bashEnv = join(fixture.root, "selection-env-read-probe.sh");
    const probe = [
      "selection_read_probe() {",
      '  case "${BASH_COMMAND}" in',
      `    'value="\${line#*=}"') case "\${name-}" in RMD_SELECTED_INSTANCE_REGISTRY|RMD_INSTANCE_REGISTRY_DIGEST|RMD_INSTANCE_REGISTRY_FILE_BINDING) printf v >> "\${RMD_SELECTION_ENV_READ_MARKER}";; esac ;;`,
      `    'val="\${line#*=}"') case "\${name-}" in RMD_SELECTED_INSTANCE_REGISTRY|RMD_INSTANCE_REGISTRY_DIGEST|RMD_INSTANCE_REGISTRY_FILE_BINDING) printf l >> "\${RMD_SELECTION_ENV_READ_MARKER}";; esac ;;`,
      "  esac",
      "}",
      "trap selection_read_probe DEBUG",
    ].join("\n") + "\n";
    writeFileSync(bashEnv, probe);
    const probeScript = join(fixture.root, "recycle-container.sh");
    writeFileSync(probeScript, [
      "name=RMD_SELECTED_INSTANCE_REGISTRY", "line=RMD_SELECTED_INSTANCE_REGISTRY=fixture", 'value="${line#*=}"',
      "name=RMD_INSTANCE_REGISTRY_DIGEST", "line=RMD_INSTANCE_REGISTRY_DIGEST=fixture", 'value="${line#*=}"',
      "name=RMD_INSTANCE_REGISTRY_FILE_BINDING", "line=RMD_INSTANCE_REGISTRY_FILE_BINDING=fixture", 'value="${line#*=}"',
      "name=RMD_INSTANCE_REGISTRY_DIGEST", "line=RMD_INSTANCE_REGISTRY_DIGEST=fixture", 'val="${line#*=}"',
      "name=RMD_INSTANCE_REGISTRY_FILE_BINDING", "line=RMD_INSTANCE_REGISTRY_FILE_BINDING=fixture", 'val="${line#*=}"',
    ].join("\n") + "\n");
    const probeRun = spawnSync("bash", [probeScript], {
      encoding: "utf8", env: { ...process.env, BASH_ENV: bashEnv, RMD_SELECTION_ENV_READ_MARKER: readMarker },
    });
    assert.equal(probeRun.status, 0, probeRun.stderr);
    assert.equal(readFileSync(readMarker, "utf8"), "vvvll", "the DEBUG probe must detect every selected-value assignment shape");
    rmSync(readMarker, { force: true });
    writeFileSync(envPath, [
      ...containerEnvLines(),
      `RMD_SELECTED_INSTANCE_REGISTRY=${untrustedPath}`,
      `RMD_INSTANCE_REGISTRY_DIGEST=${"c".repeat(64)}`,
      `RMD_INSTANCE_REGISTRY_FILE_BINDING=${"d".repeat(64)}`,
    ].join("\n") + "\n");
    const inherited = fixture.bare("private-good", [], {
      STUB_PREVIOUS_ENV: envPath, BASH_ENV: bashEnv, RMD_SELECTION_ENV_READ_MARKER: readMarker,
    });
    assert.equal(inherited.status, 0, inherited.stderr);
    assert.equal(existsSync(readMarker), false, "normal inheritance must not assign selected values from Config.Env");
    const selectionStart = source.indexOf('if [ "${SELECTED_REGISTRY_ACTIVE}" != 1 ]; then');
    const leaveStart = source.indexOf('if [ "${LEAVE_SELECTED_REGISTRY}" = 1 ]; then', selectionStart);
    const selectionEnd = source.indexOf("  # W1-T2553: FALL BACK TO THE SHELL", selectionStart);
    assert.ok(selectionStart >= 0 && leaveStart > selectionStart && selectionEnd > leaveStart);
    const normalInheritance = source.slice(selectionStart, leaveStart);
    assert.doesNotMatch(normalInheritance, /(?:selected_env|digest_env|binding_env)="\$\{line#\*=\}"/);
    const driftStart = source.indexOf("  # ── THE DRIFT CHECK:");
    const driftCheck = source.slice(driftStart, selectionStart);
    const declaredNameSkip = driftCheck.indexOf('if is_declared_runtime_var "${name}"; then continue; fi');
    assert.ok(driftStart >= 0 && declaredNameSkip >= 0 && declaredNameSkip < driftCheck.indexOf('value="${line#*=}"'),
      "runtime drift must skip declared names before generic Config.Env value extraction");
    const captureStart = source.indexOf("  # W1-T2553: FALL BACK TO THE SHELL");
    const captureEnd = source.indexOf("\nelse", captureStart);
    const captureLoop = source.slice(captureStart, captureEnd);
    const selectedCaptureSkip = captureLoop.indexOf('if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then');
    assert.ok(captureStart >= 0 && selectedCaptureSkip >= 0 && selectedCaptureSkip < captureLoop.indexOf('val="${line#*=}"'),
      "active selection must skip generic Config.Env value capture");
    const launch = inherited.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    assert.deepEqual(launch.argv.filter(a => /^RMD_(?:SELECTED_INSTANCE_REGISTRY|INSTANCE_REGISTRY_DIGEST|INSTANCE_REGISTRY_FILE_BINDING)=/.test(a)), controlPacket);
    assert.ok(launch.argv.includes(`type=bind,src=${fixture.selected},dst=/home/node/.config/remudero/selected-registry.yaml,readonly`));
    assert.equal(`${inherited.stdout}${inherited.stderr}`.includes(untrustedPath), false);
  } finally { fixture.cleanup(); }
});

test("W1-T11617 criterion 2: mixed orphan selection and unrelated runtime drift keeps the drift refusal and remedy", () => {
  const fixture = bareSelectedInstall();
  try {
    const envPath = join(fixture.root, "previous-env-with-mixed-drift");
    writeFileSync(envPath, `GH_TOKEN=fixture-not-a-token\nRMD_INSTANCE_REGISTRY_DIGEST=${"a".repeat(64)}\nSOME_UNKNOWN_VAR=surprise\n`);
    const refused = fixture.bare("good", [], { STUB_PREVIOUS_ENV: envPath });
    assert.notEqual(refused.status, 0, "mixed selection and undeclared runtime state must refuse");
    assert.match(refused.stderr, /carries a runtime variable this recycle does not declare:.*SOME_UNKNOWN_VAR/);
    assert.match(refused.stderr, /Add it to RMD_DAEMON_RUNTIME_ENV_VARS in deploy\/runtime-env-vars\.sh/);
    assert.doesNotMatch(refused.stderr, /Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path>/);
    assert.equal(refused.calls.some(isStop), false);
    assert.equal(refused.calls.some(isRm), false);
    assert.equal(refused.calls.some(c => isRun(c) && c.argv.includes("-d")), false);
    const ledger = join(fixture.root, "state", "state", "ledger.ndjson");
    assert.equal(existsSync(ledger) && readFileSync(ledger, "utf8").includes('"recycle.selection_left"'), false);
  } finally { fixture.cleanup(); }
});

test("W1-T11454 criterion 2: the leave flag removes only a qualified selection, refuses catalog fallback, and ledgers only a successful replacement", () => {
  const fixture = bareSelectedInstall();
  try {
    const seed = fixture.bare("private-good");
    assert.equal(seed.status, 0, seed.stderr);
    const seedLaunch = seed.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    const digest = seedLaunch.argv.find(a => /^RMD_INSTANCE_REGISTRY_DIGEST=[a-f0-9]{64}$/.test(a))?.slice("RMD_INSTANCE_REGISTRY_DIGEST=".length);
    const binding = seedLaunch.argv.find(a => /^RMD_INSTANCE_REGISTRY_FILE_BINDING=[a-f0-9]{64}$/.test(a))?.slice("RMD_INSTANCE_REGISTRY_FILE_BINDING=".length);
    assert.ok(digest && binding, "the positive control captured the real qualified packet");
    const env = join(fixture.root, "previous-env");
    writeFileSync(env, `GH_TOKEN=fixture-not-a-token\nRMD_RESTART_THROTTLE_S=60\nRMD_INSTANCE_REGISTRY_DIGEST=${digest}\nRMD_INSTANCE_REGISTRY_FILE_BINDING=${binding}\nRMD_SELECTED_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml\n`);
    const left = fixture.bare("private-good", ["--leave-selected-registry"], { STUB_PREVIOUS_ENV: env });
    assert.equal(left.status, 0, left.stderr);
    const launch = left.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    assert.equal(launch.argv.some(a => a.includes("selected-registry.yaml")), false, "the mount and alias are gone");
    assert.equal(launch.argv.some(a => /^RMD_(SELECTED_INSTANCE_REGISTRY|INSTANCE_REGISTRY_DIGEST|INSTANCE_REGISTRY_FILE_BINDING)=/.test(a)), false);
    assert.equal(launch.argv.some(a => a.startsWith("RMD_INSTANCE_REGISTRY=")), false, "leave does not retain a compatibility fallback");
    assert.ok(launch.argv.includes("RMD_RESTART_THROTTLE_S=60"), "unrelated runtime state stays");
    const ledger = join(fixture.root, "state", "state", "ledger.ndjson");
    const rows = () => readFileSync(ledger, "utf8").split("\n").filter(line => line.includes('"recycle.selection_left"'));
    assert.equal(rows().length, 1);
    assert.equal(rows()[0]!.includes(fixture.selected), false, "the row names no path");
    const failed = fixture.bare("pull-fail", ["--leave-selected-registry"], { STUB_PREVIOUS_ENV: env, STUB_SELECTED_MOUNT: "1" });
    assert.notEqual(failed.status, 0);
    assert.equal(rows().length, 1, "a refused replacement claims nothing");
    for (const catalog of ["/home/node/Remudero/.remudero/daemon-instances.yaml", "/home/node/.config/remudero/selected-registry.yaml"]) {
      const withCatalog = join(fixture.root, "previous-env-with-catalog");
      writeFileSync(withCatalog, `${readFileSync(env, "utf8")}RMD_INSTANCE_REGISTRY=${catalog}\n`);
      const refused = fixture.bare("private-good", ["--leave-selected-registry"], { STUB_PREVIOUS_ENV: withCatalog });
      assert.notEqual(refused.status, 0, "a retained catalog or ambiguous alias must refuse");
      assert.match(refused.stderr, /catalog_fallback/);
      assert.match(refused.stderr, /NOTHING has been touched/);
      assert.equal(refused.calls.some(isStop), false);
      assert.equal(rows().length, 1, "an incompatible leave never claims selection_left");
    }
    for (const wrongEnv of [
      readFileSync(env, "utf8").replace(digest, "c".repeat(64)),
      readFileSync(env, "utf8").replace(binding, "d".repeat(64)),
    ]) {
      const unqualifiedEnv = join(fixture.root, "previous-env-unqualified");
      writeFileSync(unqualifiedEnv, wrongEnv);
      const refused = fixture.bare("private-good", ["--leave-selected-registry"], { STUB_PREVIOUS_ENV: unqualifiedEnv });
      assert.notEqual(refused.status, 0, "a syntactically shaped but mismatched packet is not qualified");
      assert.match(refused.stderr, /leave_unqualified/);
      assert.equal(refused.calls.some(isStop), false);
      assert.equal(rows().length, 1, "an unqualified packet never claims selection_left");
    }
    const contradictory = fixture.bare("private-good", ["--leave-selected-registry"], { RMD_SELECTED_INSTANCE_REGISTRY: fixture.selected });
    assert.equal(contradictory.status, 2);
    assert.match(contradictory.stderr, /contradicts|refusal\/failure/);
    assert.equal(contradictory.calls.some(isStop), false);
  } finally { fixture.cleanup(); }
});

test("explicit selected registry leaves a distinct legacy catalog in the daemon environment", () => {
  const fixture = privateRecyclerFixture();
  const legacyCatalog = "/home/node/Remudero/.remudero/daemon-instances.yaml";
  try {
    const result = fixture.run("private-good", false, { RMD_INSTANCE_REGISTRY: legacyCatalog, RMD_SELECTED_INSTANCE_REGISTRY: fixture.selected });
    assert.equal(result.status, 0, result.stderr);
    const launch = result.calls.find(c => isRun(c) && c.argv.includes("-d"))!;
    assert.ok(launch.argv.includes("RMD_SELECTED_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml"));
    assert.ok(launch.argv.includes(`RMD_INSTANCE_REGISTRY=${legacyCatalog}`));
    assert.equal(launch.argv.includes("RMD_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml"), false,
      "explicit new selection must not overwrite the legacy catalog variable");
  } finally { fixture.cleanup(); }
});

test("private registry selection preserves legacy and refuses unknown selected inputs: two consecutive selected launches", () => {
  const fixture = privateRecyclerFixture(["gh_app_id: 123", "gh_app_installation_id: 456",
    "gh_app_private_key_path: /home/node/.claude/synthetic-app.pem"]);
  writeFileSync(join(fixture.root, "claude", "synthetic-app.pem"), "synthetic fixture key\n", { mode: 0o600 });
  try {
    const first = fixture.run("private-good");
    assert.equal(first.status, 0, first.stderr);
    const launch = first.calls.find(c => isRun(c) && c.argv.includes("-d"))!;
    const env = [...IMAGE_ENV_LINES, ...launch.argv.flatMap((arg, i) => {
      if (arg !== "-e") return [];
      const value = launch.argv[i + 1]!;
      return [value.includes("=") ? value : `${value}=${DECLARED_RUNTIME_FIXTURE[value] ?? ""}`];
    })];
    assert.ok(env.some(line => line.startsWith("RMD_INSTANCE_REGISTRY_FILE_BINDING=")));
    const previousEnv = join(fixture.root, "previous-env");
    writeFileSync(previousEnv, env.join("\n") + "\n");
    const second = fixture.run("private-good", false, { STUB_PREVIOUS_ENV: previousEnv });
    assert.equal(second.status, 0, second.stderr);
    const secondLaunch = second.calls.find(c => isRun(c) && c.argv.includes("-d"))!;
    assert.ok(secondLaunch, "the next recycle must accept its own generated runtime contract");
    assert.deepEqual(secondLaunch.argv, launch.argv, "unchanged selected evidence renders identical replacement arguments");
    writeFileSync(previousEnv, env.join("\n") + "\nRMD_INSTANCE_REGISTRY_UNDECLARED=unknown\n");
    const refused = fixture.run("private-good", false, { STUB_PREVIOUS_ENV: previousEnv });
    assert.equal(refused.status, 1);
    assert.equal(refused.calls.some(isStop), false, "recognizing the binding must not admit arbitrary selected runtime names");
  } finally { fixture.cleanup(); }
});

test("selected private recycler refuses unsupported image remote namespace and revised binding before stop", () => {
  for (const mode of ["private-old-image", "private-remote", "private-revised"]) {
    const fixture = privateRecyclerFixture();
    try {
      const result = fixture.run(mode);
      assert.notEqual(result.status, 0, mode);
      assert.equal(result.calls.some(isStop), false, `${mode} must leave the outgoing worker container untouched`);
      assert.equal(result.calls.some(isRm), false);
      assert.equal(result.calls.some(c => isRun(c) && c.argv.includes("-d")), false);
      assert.equal(existsSync(join(fixture.root, "state/state/PAUSE")), false, "a preflight refusal leaves no automation pause");
    } finally { fixture.cleanup(); }
  }
});

test("private registry selection defaults and falsifiers forbid live effects: real serve assembly", async () => {
  const fixture = privateRecyclerFixture();
  try {
    const legacyCatalog = "/home/node/Remudero/.remudero/daemon-instances.yaml";
    const result = fixture.run("private-good", true, { RMD_INSTANCE_REGISTRY: legacyCatalog, RMD_SELECTED_INSTANCE_REGISTRY: fixture.selected });
    assert.equal(result.status, 0, result.stderr);
    const probe = result.calls.findIndex(c => isRun(c) && c.argv.some(a => a.includes("selected-registry-capability-")));
    assert.ok(probe >= 0 && result.calls.findIndex(isStop) > probe);
    const launch = result.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    assert.ok(launch.argv.includes(`type=bind,src=${fixture.selected},dst=/home/node/.config/remudero/selected-registry.yaml,readonly`));
    assert.ok(launch.argv.includes("RMD_SELECTED_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml"));
    assert.ok(launch.argv.includes(`RMD_INSTANCE_REGISTRY=${legacyCatalog}`));
    assert.equal(launch.argv.includes("RMD_INSTANCE_REGISTRY=/home/node/.config/remudero/selected-registry.yaml"), false);
    assert.ok(launch.argv.includes("sha256:PULLEDID"), "the launched image must be the immutable qualified image, not a moving tag");
    const packet = hostLaunchPacket(fixture.selected);
    assert.ok(launch.argv.includes(`RMD_INSTANCE_REGISTRY_FILE_BINDING=${packet.split("\n")[4]}`));
  } finally { fixture.cleanup(); }
});

const SHIFTED_REGISTRY_TITLES = [
  "private registry selection reaches real host and daemon readers: recorded readonly mount and image reader",
  "private registry selection defaults and falsifiers forbid live effects: real serve assembly",
];

test("W1-T13232 criterion 1: the private registry selection tests pass with the clock a week and a year ahead", { timeout: 300000 }, () => {
  const escape = (title: string) => title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = `^(?:${SHIFTED_REGISTRY_TITLES.map(escape).join("|")})$`;
  for (const days of [7, 400]) {
    // A private TMPDIR: a shifted run's temp sweep would read every rmd-* directory in the shared one as stale.
    const scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}registry-shifted-`));
    try {
      const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
        "--import", "./scripts/clock-shift.mjs", "--test-name-pattern", pattern, "test/recycle-container.test.ts"], {
        cwd: REPO_ROOT, encoding: "utf8", timeout: 120000, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, TMPDIR: scratch, FK_SHIFT_DAYS: String(days), NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined },
      });
      const tap = result.stdout + result.stderr;
      assert.equal(result.error, undefined, `+${days} d: setup or capacity is not a result: ${result.error?.message}`);
      assert.match(tap, /^# tests 2$/m, `+${days} d: both registry tests must really run:\n${tap}`);
      for (const title of SHIFTED_REGISTRY_TITLES) {
        assert.ok(tap.split("\n").some(line => /^ok \d+ - /.test(line) && line.endsWith(` - ${title}`)), `+${days} d: ${title} passes\n${tap}`);
      }
      assert.match(tap, /^# fail 0$/m, `+${days} d:\n${tap}`);
      assert.equal(result.status, 0, tap);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
});

test("W1-T13232 criterion 2: the binding the registry tests expect still names the original file, so equal bytes at another file never pass", () => {
  const fixture = privateRecyclerFixture();
  try {
    const twinPath = join(fixture.root, "twin-private.yaml");
    writeFileSync(twinPath, readFileSync(fixture.selected), { mode: 0o600 });
    const original = hostLaunchPacket(fixture.selected).split("\n");
    const twin = hostLaunchPacket(realpathSync(twinPath)).split("\n");
    assert.equal(twin[2], original[2], "the twin carries the same bytes");
    assert.notEqual(twin[4], original[4], "equal bytes at another file are another physical identity");
    const result = fixture.run("private-good");
    assert.equal(result.status, 0, result.stderr);
    const launch = result.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)!;
    assert.ok(launch, "the positive control reaches the actual final launch");
    assert.ok(launch.argv.includes(`RMD_INSTANCE_REGISTRY_FILE_BINDING=${original[4]}`), "the launch carries the original file's binding");
    assert.equal(launch.argv.includes(`RMD_INSTANCE_REGISTRY_FILE_BINDING=${twin[4]}`), false, "and never a twin's");
  } finally { fixture.cleanup(); }
});

test("private registry selection defaults and falsifiers forbid live effects: final launch binding survives the stop wait", () => {
  for (const serve of [false, true]) {
    const fixture = privateRecyclerFixture();
    try {
      const result = fixture.run("private-final-revised", serve);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.calls.some(isStop), "the synthetic revision occurs after image qualification at the recorded stop");
      assert.equal(result.calls.some(c => isRun(c) && c.argv.includes("-d")), false,
        "the final binding check must refuse the original argument snapshot after the wait");
      assert.equal(result.calls.some(c => c.bin === "forbidden"), false);
      assert.equal((result.stdout + result.stderr).includes(fixture.root), false);
    } finally { fixture.cleanup(); }
  }
});

function registryDeletionChildEnv(scratch: string, phase: "intact" | "deleted" | "restored", parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent, TMPDIR: scratch, NODE_TEST_CONTEXT: undefined };
  if (env.NODE_V8_COVERAGE) {
    // These are different programs at one copied pathname, not coverage of the committed tree.
    // Collect each variant separately rather than contaminating the owning source-map corpus.
    const coverage = join(scratch, `coverage-${phase}`);
    mkdirSync(coverage, { recursive: true });
    env.NODE_V8_COVERAGE = coverage;
  }
  return env;
}

test("mutant coverage is retained per source variant and never mixed into head evidence", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}mutant-coverage-`));
  const prior = process.env.NODE_V8_COVERAGE;
  const parent = join(root, "parent");
  mkdirSync(parent);
  try {
    const parentEnv = { ...process.env, NODE_V8_COVERAGE: parent };
    const variants = new Set<string>();
    for (const phase of ["intact", "deleted", "restored"] as const) {
      const env = registryDeletionChildEnv(root, phase, parentEnv);
      const child = spawnSync(process.execPath, ["--input-type=module", "-e",
        `function variantProbe() { return ${JSON.stringify(phase)}; } variantProbe();`],
        { env, cwd: root, encoding: "utf8", timeout: 10000 });
      assert.equal(child.status, 0, child.stderr);
      const coverage = join(root, `coverage-${phase}`);
      assert.equal(env.NODE_V8_COVERAGE, coverage,
        "the child's collector is the exact owned fixture variant before reading any report");
      const reports = readdirSync(coverage).filter(name => /^coverage-.*[.]json$/.test(name));
      assert.ok(reports.length > 0, "the real child must retain actual V8 evidence");
      assert.ok(reports.some(name => JSON.parse(readFileSync(join(coverage, name), "utf8")).result
        .some((entry: { functions: Array<{ functionName: string; ranges: Array<{ count: number }> }> }) => entry.functions
          .some(fn => fn.functionName === "variantProbe" && fn.ranges.some(range => range.count > 0)))));
      assert.deepEqual(readdirSync(parent), [], "mutant source must never enter the HEAD collector");
      assert.notEqual(env.NODE_V8_COVERAGE, parent);
      assert.equal(process.env.NODE_V8_COVERAGE, prior, "a child-variant control must preserve the parent's collector");
      variants.add(env.NODE_V8_COVERAGE);
    }
    assert.equal(variants.size, 3, "intact, deleted and restored each retain their own source-map identity");
    assert.equal(registryDeletionChildEnv(root, "intact", {}).NODE_V8_COVERAGE, undefined,
      "ordinary uninstrumented proofs preserve genuine absence");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Delete actual production mechanisms in isolated copies, then run frozen behavioral proofs.
test("private registry selection defaults and falsifiers forbid live effects: recorded independent production deletions", { timeout: 600000 }, t => {
  const prefix = "private registry selection defaults and falsifiers forbid live effects";
  const cases = [
    { name: "default selection", source: "src/lib/instance-mode.ts", suite: "test/shadow-instance-safety.test.ts",
      title: prefix, deletion: '  const selected = runtimeInstanceRegistryText();\n  if (selected !== undefined) return selected;\n',
      failure: "the actual default reads selected bytes" },
    { name: "daemon final binding", source: "src/lib/instance-mode.ts", suite: "test/shadow-instance-safety.test.ts",
      title: "selected runtime changed binding is rechecked at the real final arm observer seam",
      deletion: "  if (runtimeInstanceRegistryText() !== undefined) await assertInstanceRegistryRuntimeCurrent();\n",
      failure: "Missing expected rejection" },
    { name: "recycler launch forwarding", source: "deploy/recycle-container.sh", suite: "test/recycle-container.test.ts",
      title: "private registry selection reaches real host and daemon readers: recorded readonly mount and image reader",
      deletion: '  "${SELECTED_REGISTRY_LAUNCH_ARGS[@]+"${SELECTED_REGISTRY_LAUNCH_ARGS[@]}"}"\n',
      failure: "launch.argv.includes" },
    { name: "serve launch forwarding", source: "deploy/serve-container.sh", suite: "test/recycle-container.test.ts",
      title: `${prefix}: real serve assembly`,
      deletion: '  "${SELECTED_REGISTRY_LAUNCH_ARGS[@]+"${SELECTED_REGISTRY_LAUNCH_ARGS[@]}"}"\n',
      failure: "launch.argv.includes" },
    { name: "recycler final binding", source: "deploy/recycle-container.sh", suite: "test/recycle-container.test.ts",
      title: `${prefix}: final launch binding survives the stop wait`,
      deletion: 'selected_registry_recheck\nselected_registry_mounts "${DOCKER_RUN_ARGS[@]}"',
      replacement: 'selected_registry_mounts "${DOCKER_RUN_ARGS[@]}"', failure: "ERR_ASSERTION" },
    { name: "serve final binding", source: "deploy/serve-container.sh", suite: "test/recycle-container.test.ts",
      title: `${prefix}: final launch binding survives the stop wait`,
      deletion: 'if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then selected_registry_recheck; fi\n',
      failure: "ERR_ASSERTION" },
  ];
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  for (const control of cases) {
    const sandbox = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}registry-deletion-`));
    try {
      for (const dir of ["src", "deploy", "test/helpers", "test/setup"]) {
        cpSync(join(REPO_ROOT, dir), join(sandbox, dir), { recursive: true });
      }
      for (const file of ["package.json", "tsconfig.json", "test/shadow-instance-safety.test.ts", "test/recycle-container.test.ts"]) {
        cpSync(join(REPO_ROOT, file), join(sandbox, file));
      }
      for (const dir of ["node_modules", "scripts", "packages", "plan", "settings"]) symlinkSync(join(REPO_ROOT, dir), join(sandbox, dir), "dir");
      const scratch = join(sandbox, "scratch");
      mkdirSync(scratch);
      const sourcePath = join(sandbox, control.source), suitePath = join(sandbox, control.suite);
      const original = readFileSync(sourcePath), frozenSuite = readFileSync(suitePath);
      const originalDigest = digest(original), suiteDigest = digest(frozenSuite);
      const text = original.toString("utf8");
      assert.equal(text.split(control.deletion).length, 2, `${control.name}: exactly one production deletion target`);
      const removed = Buffer.from(text.replace(control.deletion, control.replacement ?? ""));
      assert.notEqual(digest(removed), originalDigest);
      assert.equal(readFileSync(join(REPO_ROOT, control.source)).equals(original), true);
      const invoke = (phase: "intact" | "deleted" | "restored") => {
        assert.equal(readFileSync(suitePath).equals(frozenSuite), true, "assertions stay byte identical across all three phases");
        const pattern = `^${control.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
        const args = ["--test", "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
          "--test-name-pattern", pattern, control.suite];
        const env = registryDeletionChildEnv(scratch, phase);
        const result = spawnSync(process.execPath, args, { cwd: sandbox, encoding: "utf8", timeout: 60000,
          maxBuffer: 4 * 1024 * 1024, env });
        const tap = result.stdout + result.stderr;
        t.diagnostic(JSON.stringify({ control: control.name, phase, source: control.source,
          variantCoverageDirectory: env.NODE_V8_COVERAGE ?? null,
          sourceDigest: digest(readFileSync(sourcePath)), suiteDigest, args, status: result.status,
          signal: result.signal, error: result.error?.message, tap }));
        assert.equal(result.error, undefined, `${control.name}/${phase}: setup or capacity is not a behavioral result`);
        assert.equal(result.signal, null, tap);
        assert.match(tap, /^# tests 1$/m, `${control.name}/${phase}: the frozen title must really execute`);
        assert.ok(tap.includes(`- ${control.title}`), tap);
        if (phase === "deleted") {
          assert.equal(result.status, 1, tap);
          assert.match(tap, /^# fail 1$/m);
          assert.match(tap, /ERR_ASSERTION/, "a loader or missing fixture failure cannot kill a deletion");
          assert.ok(tap.includes(control.failure), tap);
        } else {
          assert.equal(result.status, 0, tap);
          assert.match(tap, /^# fail 0$/m);
          assert.match(tap, /^# pass 1$/m);
        }
      };
      invoke("intact");
      try {
        writeFileSync(sourcePath, removed);
        invoke("deleted");
      } finally {
        writeFileSync(sourcePath, original);
        assert.equal(readFileSync(sourcePath).equals(original), true, "restore the exact source bytes, including on failure");
      }
      invoke("restored");
      assert.equal(digest(readFileSync(sourcePath)), originalDigest);
      assert.equal(readFileSync(join(REPO_ROOT, control.source)).equals(original), true, "the current head is never mutated");
    } finally { rmSync(sandbox, { recursive: true, force: true }); }
  }
});

test("private registry selection defaults and falsifiers forbid live effects: real image identity and catches", () => {
  for (const serve of [false, true]) for (const mode of ["private-alias", "private-replaced", "private-lost-binding", "private-marker-only", "private-probe-fail"]) {
    const fixture = privateRecyclerFixture();
    try {
      const result = fixture.run(mode, serve);
      assert.equal(result.status, 2, `${mode}: ${result.stderr}`);
      const imageProbeIndex = result.calls.findIndex(c => isRun(c) && c.argv.includes("--rm"));
      assert.ok(imageProbeIndex >= 0, "the real bounded probe ran");
      assert.equal(result.calls.some(c => isStop(c) || isRm(c) || (isRun(c) && c.argv.includes("-d"))), false,
        "an unqualified physical mapping or failed reader cannot reach replacement effects");
      assert.equal(result.calls.some(c => c.bin === "forbidden"), false, "GitHub, git, service and installer effects stay trapped");
      const azCalls = result.calls.map((call, index) => ({ call, index })).filter(({ call }) => call.bin === "az");
      assert.deepEqual(azCalls.map(({ call }) => call.argv.join(" ")),
        ["login --identity --output none", "acr login -n test-registry"],
        "only the contained managed-identity and registry login transports may run");
      assert.ok(azCalls.every(({ index }) => index < imageProbeIndex), "Azure authentication completes before the image probe");
      assert.equal((result.stdout + result.stderr).includes(fixture.root), false);
      assert.equal(existsSync(join(fixture.root, "state/state/PAUSE")), false);
    } finally { fixture.cleanup(); }
  }
});

test("private registry selection defaults and falsifiers forbid live effects: hostile paths remain single shell arguments", () => {
  const fixture = privateRecyclerFixture();
  try {
    const selectedFile = join(fixture.root, "private '$(touch forbidden-host-effect)' [opaque].yaml");
    writeFileSync(selectedFile, readFileSync(fixture.selected), { mode: 0o600 });
    const selected = realpathSync(selectedFile);
    const result = fixture.run("private-good", true, { RMD_INSTANCE_REGISTRY: selected });
    assert.equal(result.status, 0, result.stderr);
    const launch = result.calls.find(c => isRun(c) && c.argv.includes("-d"))!;
    assert.ok(launch.argv.includes(`type=bind,src=${selected},dst=/home/node/.config/remudero/selected-registry.yaml,readonly`));
    assert.equal(result.calls.some(c => c.bin === "forbidden"), false);
    assert.equal(existsSync(join(REPO_ROOT, "forbidden-host-effect")), false);
    assert.equal((result.stdout + result.stderr).includes(selected), false);
    for (const invalid of ["private,alias.yaml", "private\nalias.yaml"]) {
      const path = join(fixture.root, invalid); writeFileSync(path, readFileSync(fixture.selected));
      const refused = fixture.run("private-good", true, { RMD_INSTANCE_REGISTRY: path });
      assert.equal(refused.status, 2); assert.deepEqual(refused.calls, []);
    }
  } finally { fixture.cleanup(); }
});

test("selected private serve refuses missing capability namespace or explicit selection before stop", () => {
  for (const mode of ["private-old-image", "private-remote", "private-revised", "private-empty"]) {
    const fixture = privateRecyclerFixture();
    try {
      const result = fixture.run(mode, true, mode === "private-empty" ? { RMD_INSTANCE_REGISTRY: "" } : {});
      assert.notEqual(result.status, 0, mode);
      assert.equal(result.calls.some(isStop), false, mode);
      assert.equal(result.calls.some(isRm), false);
      assert.equal(result.calls.some(c => isRun(c) && c.argv.includes("-d")), false);
      if (mode === "private-empty") {
        assert.deepEqual(result.calls, []); assert.match(result.stderr, /selected registry unavailable/);
      }
    } finally { fixture.cleanup(); }
  }
});

test("selected private launcher diagnostics hide operational values including dry-run arguments", () => {
  for (const [serve, dryRun] of [[false, false], [true, false], [true, true]]) {
    const fixture = privateRecyclerFixture();
    try {
      const result = fixture.run("private-good", serve, {}, dryRun);
      assert.equal(result.status, 0, result.stderr);
      const publicOutput = result.stdout + result.stderr;
      for (const privateValue of [fixture.root, "remudero-private-fixture", "test-registry.azurecr.io/remudero:latest"]) {
        assert.equal(publicOutput.includes(privateValue), false, "public diagnostics are not a private-file disclosure channel");
      }
      assert.match(publicOutput, /selected.*(lifecycle|registry)/);
      if (dryRun) assert.equal(result.calls.some(c => isStop(c) || (isRun(c) && c.argv.includes("-d"))), false);
    } finally { fixture.cleanup(); }
  }
});

test("selected private file is refused when a broad runtime mount would expose a second path", () => {
  for (const serve of [false, true]) {
    const fixture = privateRecyclerFixture();
    try {
      const alias = join(fixture.root, "state", "other-private-path.yaml");
      writeFileSync(alias, readFileSync(fixture.selected), { mode: 0o600 });
      const result = fixture.run("private-good", serve, { RMD_INSTANCE_REGISTRY: alias });
      assert.notEqual(result.status, 0);
      assert.equal(result.calls.some(isStop), false, "the exact-file denial must not be bypassable through a preexisting broad state mount");
      assert.equal(result.calls.some(c => isRun(c) && c.argv.includes("-d")), false);
      assert.equal((result.stdout + result.stderr).includes(fixture.root), false);
    } finally { fixture.cleanup(); }
  }
});

test("selected private recycler preserves configured app and heap fields after image qualification", () => {
  const fixture = privateRecyclerFixture(["gh_app_id: 4648213", "gh_app_installation_id: 155256285",
    "gh_app_private_key_path: /home/node/.claude/rmd-app.pem", "max_old_space_mb: 4096"]);
  try {
    const result = fixture.run("private-good");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(runEnvValues(result, "GH_APP_ID"), ["4648213"]);
    assert.deepEqual(runEnvValues(result, "GH_APP_INSTALLATION_ID"), ["155256285"]);
    assert.deepEqual(runEnvValues(result, "GH_APP_PRIVATE_KEY_PATH"), ["/home/node/.claude/rmd-app.pem"]);
    assert.deepEqual(runEnvValues(result, "NODE_OPTIONS"), ["--max-old-space-size=4096 --max-semi-space-size=16"]);
    assert.deepEqual(runEnvValues(result, "RMD_SHADOW_MODE"), [], "reading existing mode does not authorize activation");
  } finally { fixture.cleanup(); }
});

function selectedDiagnosticFilter(input: string) {
  return spawnSync("bash", ["-c",
    'source "$1"; SELECTED_REGISTRY_CALLER=recycle-container; ' +
      'SELECTED_REGISTRY_DIAGNOSTIC_COMPLETION=fixture-end-frame; selected_registry_diagnostic_filter',
    "fixture", SCRIPT], { cwd: REPO_ROOT, encoding: "utf8", input, timeout: 10000 });
}

test("W1-T13584: the selected filter names the worker smoke verdict and code, never its message", () => {
  const longestCode = "E" + "X".repeat(39);
  const result = selectedDiagnosticFilter([
    "WORKER-SMOKE FAIL ENOENT: open FAILED /private-smoke/credentials.json",
    "  WORKER-SMOKE FAIL EACCES permission denied /private-smoke/state",
    "\t  smoke-output| WORKER-SMOKE FAIL E_2: REFUSING /private-smoke/log",
    "smoke-output| WORKER-SMOKE PASS OK",
    `WORKER-SMOKE PASS ${longestCode}: secret-value --dry-run`,
    "fixture-end-frame",
    "WORKER-SMOKE FAIL AFTER_COMPLETION: /private-smoke/after",
    "",
  ].join("\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    "recycle-container: worker smoke verdict: FAIL ENOENT",
    "recycle-container: worker smoke verdict: FAIL EACCES",
    "recycle-container: worker smoke verdict: FAIL E_2",
    "recycle-container: worker smoke verdict: PASS OK",
    `recycle-container: worker smoke verdict: PASS ${longestCode}`,
    "",
  ].join("\n"));
  assert.doesNotMatch(result.stdout, /private-smoke|credentials|permission denied|secret-value|AFTER_COMPLETION/);
  assert.equal(result.stderr, "");
  const capped = selectedDiagnosticFilter("WORKER-SMOKE FAIL ENOENT: /private-smoke/state\n".repeat(65) + "fixture-end-frame\n");
  assert.equal(capped.status, 0, capped.stderr);
  assert.equal(capped.stdout, "recycle-container: worker smoke verdict: FAIL ENOENT\n".repeat(64));
  const incomplete = selectedDiagnosticFilter("WORKER-SMOKE FAIL ENOENT: /private-smoke/state");
  assert.equal(incomplete.status, 2, incomplete.stderr);
  assert.equal(incomplete.stdout, "recycle-container: worker smoke verdict: FAIL ENOENT\n");
});

test("W1-T13584: a worker smoke line without a code token stays withheld", () => {
  const invalid = [
    "WORKER-SMOKE FAIL missing /private-smoke/state",
    "  smoke-output| WORKER-SMOKE FAIL E: /private-smoke/state",
    `WORKER-SMOKE FAIL E${"X".repeat(40)}: /private-smoke/state`,
    ...["1BAD", "_BAD", "ERROR-PATH", "ENOENT/path", "ENOENT\tmessage", "ENOENT.message"].map(
      token => `WORKER-SMOKE FAIL ${token}: /private-smoke/state`),
    "WORKER-SMOKE FAIL",
    "WORKER-SMOKE UNKNOWN ENOENT: /private-smoke/state",
    "other-prefix WORKER-SMOKE FAIL ENOENT: /private-smoke/state",
  ];
  const result = selectedDiagnosticFilter([...invalid,
    "WORKER-SMOKE FAIL missing: FAILED /private-smoke/state",
    "WORKER-SMOKE FAIL missing: --dry-run /private-smoke/state",
    "recycle-container: REFUSING -- selected registry unavailable (missing).",
    "  Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy/recycle-container.sh --instance fixture, or add --leave-selected-registry with no selection to leave it.",
    "REFUSING private-value", "FAILED /private-smoke/state", "--dry-run private-value", "private-value", "  ",
    "fixture-end-frame", "",
  ].join("\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout,
    "recycle-container: selected lifecycle diagnostic (private details withheld).\n".repeat(invalid.length) + [
      "recycle-container: selected lifecycle reported refusal/failure (private details withheld).",
      "recycle-container: selected lifecycle dry-run; image capability and live effects NOT RUN.",
      "recycle-container: REFUSING -- selected registry unavailable (missing).",
      "Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy/recycle-container.sh --instance fixture, or add --leave-selected-registry with no selection to leave it.",
      "recycle-container: selected lifecycle reported refusal/failure (private details withheld).",
      "recycle-container: selected lifecycle reported refusal/failure (private details withheld).",
      "recycle-container: selected lifecycle dry-run; image capability and live effects NOT RUN.",
      "recycle-container: selected lifecycle diagnostic (private details withheld).", "",
    ].join("\n"));
  assert.doesNotMatch(result.stdout, /worker smoke verdict:|private-smoke|private-value/);
  assert.equal(result.stderr, "");
  const oversized = selectedDiagnosticFilter("x".repeat(8193));
  assert.equal(oversized.status, 2, oversized.stderr);
  assert.equal(oversized.stdout, "recycle-container: selected lifecycle oversized diagnostic withheld.\n");
});

test("selected private shared guards cover mount aliases unknown syntax and diagnostic completion", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selected-shared-guards-`));
  const selected = join(root, "private.yaml"), safe = join(root, "safe"), alias = join(root, "alias");
  mkdirSync(safe); writeFileSync(selected, "synthetic-private-canary\n", { mode: 0o600 });
  symlinkSync(root, alias, "dir");
  const run = (command: string, args: string[], input = "") => spawnSync("bash", ["-c",
    'source "$1"; SELECTED_REGISTRY_ACTIVE=1; SELECTED_REGISTRY_CALLER=fixture; SELECTED_REGISTRY_HOST_FILE="$2"; ' +
      'SELECTED_REGISTRY_CONTAINER_FILE=/private-selected.yaml; SELECTED_REGISTRY_DIAGNOSTIC_COMPLETION=fixture-end-frame; shift 2; ' + command,
    "fixture", SCRIPT, selected, ...args], { cwd: REPO_ROOT, encoding: "utf8", input, timeout: 10000 });
  try {
    const healthy = run('selected_registry_mounts "$@"', ["-v", `${safe}:/safe`, "--mount", `type=bind,src=${selected},dst=/private-selected.yaml,readonly`]);
    assert.equal(healthy.status, 0, healthy.stderr);
    for (const mounts of [["-v", `${root}:/broad`], ["-v", `${alias}:/symlinked-broad`], ["-v", `${selected}:/second-name:ro`],
      ["-v", "named-volume:/other"], ["-v"], ["--mount", "type=volume,src=named,dst=/other"]]) {
      const result = run('selected_registry_mounts "$@"', mounts);
      assert.equal(result.status, 2, JSON.stringify(mounts));
      assert.match(result.stderr, /mount_alias_unknown/);
      assert.equal((result.stdout + result.stderr).includes(root), false);
    }
    const complete = run("selected_registry_diagnostic_filter", [], "synthetic-private-canary\nfixture-end-frame\nafter-completion-private\n");
    assert.equal(complete.status, 0, complete.stderr);
    assert.match(complete.stdout, /private details withheld/);
    assert.doesNotMatch(complete.stdout, /synthetic-private-canary|fixture-end-frame|after-completion-private/);
    const missing = run("selected_registry_diagnostic_filter", [], "synthetic-private-canary\n");
    assert.equal(missing.status, 2, "EOF without the owned completion frame is not a certified diagnostic stream");
    const unavailable = run("TMPDIR=/nonexistent/selected-diagnostic-fixture; selected_registry_diagnostics", []);
    assert.equal(unavailable.status, 2);
    assert.match(unavailable.stderr, /diagnostics unavailable; no operation started/);
    assert.equal((unavailable.stdout + unavailable.stderr).includes(root), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("private registry selection preserves owner holds and private-safe boundaries: independent host pause and stop", () => {
  const fixture = privateRecyclerFixture(), state = join(fixture.root, "state", "state");
  mkdirSync(state);
  const pause = JSON.stringify({ reason: "owner hold", pid: 4242, host: "owner" });
  writeFileSync(join(state, "PAUSE"), pause); writeFileSync(join(state, "STOP"), "owner STOP remains authoritative\n");
  try {
    const result = fixture.run("private-good");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(state, "PAUSE"), "utf8"), pause);
    assert.equal(readFileSync(join(state, "STOP"), "utf8"), "owner STOP remains authoritative\n");
    assert.equal((result.stdout + result.stderr).includes(fixture.root), false);
    assert.deepEqual(runEnvValues(result, "RMD_SHADOW_MODE"), []);
  } finally { fixture.cleanup(); }
});

test("W1-T1010: a recycle with no captured credential refuses before mutating", () => {
  const run = runRecycle("no-token");
  assert.notEqual(run.status, 0, "no GH_TOKEN anywhere must refuse");
  assert.match(run.stderr, /REFUSING — no GH_TOKEN could be captured/);
  assert.equal(run.calls.filter(isPull).length, 0, "must not even attempt the pull");
  assert.equal(run.calls.filter(isStop).length, 0, "must not stop the container");
  assert.equal(run.calls.filter(isRm).length, 0, "must not remove the container");
  assert.equal(run.calls.filter(isRun).length, 0, "must not start a replacement");
});

test("W1-T1010: MUTANT: dropping the credential refusal lets the run reach the pull, and the guard catches it", () => {
  // The anchor tracks the refusal’s LAST line, which moved when App auth became an accepted
  // credential: the refusal now names what it checked about the App before offering a token as a
  // one-off. The mutation itself is unchanged — drop the `exit 1` and the run must reach the pull.
  const src = readFileSync(SCRIPT, "utf8");
  const anchor = '  echo "  Or, as a one-off, export GH_TOKEN in this shell and re-run." >&2\n  exit 1\nfi\n';
  assert.equal(src.split(anchor).length - 1, 1, "the mutation target must be unique");
  const dir = mkdtempSync(join(tmpdir(), "recycle-mutant-"));
  const mutant = join(dir, "recycle-container.sh");
  writeFileSync(mutant, src.replace(anchor, '  echo "  Or, as a one-off, export GH_TOKEN in this shell and re-run." >&2\nfi\n'), { mode: 0o755 });
  chmodSync(mutant, 0o755);

  const run = runRecycle("no-token", { scriptPath: mutant });
  assert.ok(run.calls.filter(isPull).length > 0, "the mutant must actually reach the pull, or this proves nothing about the guard");
  // …and the real script must not — the same claim the first test makes, restated as one property.
  assert.equal(runRecycle("no-token").calls.filter(isPull).length, 0);
});

// ── ACCEPTANCE 2: live workers past the wait refuse the recycle and remove the pause ────────────

test("W1-T1010: live workers past the wait refuse and the pause is removed", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const inflightDir = join(state, "state", "inflight");
  mkdirSync(inflightDir, { recursive: true });
  writeFileSync(
    join(inflightDir, "W1-T404.lock"),
    JSON.stringify({ pid: 123, run_id: "run-abc", host: "5efb86ede91b", startedAt: "2026-08-18T22:00:00Z" }),
  );

  const run = runRecycle("good", { stateDir: state });
  assert.notEqual(run.status, 0, "a worker still in flight past the bounded wait must refuse");
  // W1-T1046 widened this line to name BOTH populations (lane-holding and lane-less) because the
  // wait now reads both. The BEHAVIOUR this test was written for is unchanged and still asserted
  // below — refuse, name the holder, touch nothing, remove the pause — only the count wording moved.
  assert.match(run.stderr, /REFUSING — 1 lane-holding and 0 lane-less worker\(s\) still in flight/);
  assert.match(run.stderr, /W1-T404\.lock/, "the holder must be named");
  assert.equal(run.calls.filter(isStop).length, 0, "the container must not be stopped");
  assert.equal(run.calls.filter(isRm).length, 0, "the container must not be removed");
  assert.equal(run.calls.filter(isRun).length, 0, "no replacement may start");
  assert.ok(!existsSync(join(state, "state", "PAUSE")), "the pause this refusal set must not survive it");
  assert.match(run.stdout, /PAUSE engaged/, "the pause must actually have been set, not merely never removed");
  assert.match(run.stderr, /pause removed/, "and the removal must be visible, not silent");
});

test("W1-T1010: with no in-flight workers the wait clears immediately and the recycle proceeds", () => {
  const run = runRecycle("good");
  assert.equal(run.status, 0, `expected success, got status ${run.status}: ${run.stderr}`);
  assert.ok(run.calls.filter(isStop).length > 0, "the old container must be stopped");
  assert.ok(run.calls.filter(isRm).length > 0, "the old container must be removed");
  assert.ok(run.calls.filter(isRun).length > 0, "a replacement must start");
});

test("selected shell shadow reaches real lifecycle and heartbeat consumers through the recycler", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-selected-recycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = join(root, "private.yaml"), session = join(root, "session.json");
  const scratch = join(root, "scratch"), mounts = join(root, "mounts");
  mkdirSync(scratch);
  writeFileSync(mounts, `/dev/fixture ${scratch} ext4 rw 0 0\n`);
  const scratchEnv = { RMD_SCRATCH: "on", RMD_SCRATCH_ROOT: scratch, RMD_SCRATCH_MOUNTS_FILE: mounts, RMD_SCRATCH_CHECKOUTS: "off" };
  const plan = spawnSync("bash", ["-c", '. "$1"; scratch_plan "$2" remudero-daemon || exit; printf "%s\\n" "$SCRATCH_BINDS"',
    "fixture", join(REPO_ROOT, "deploy/scratch-mounts.sh"), join(root, "state-root")], {
    env: { ...process.env, ...scratchEnv }, encoding: "utf8",
  });
  assert.equal(plan.status, 0, plan.stderr);
  const mounted = plan.stdout.trim().split("\n").map(line => line + "\ttrue").join("\n");
  writeFileSync(selected, "instances:\n  fixture:\n    github_repo: owner/repo\n    mode: shadow\n");
  // The shadow candidate is captured explicitly; RMD_INSTANCE_REGISTRY is W1-T10573's active selection, left absent.
  const captured = spawnSync(process.execPath, ["--import", join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs"),
    join(REPO_ROOT, "src/lib/child-entry-argv.ts"), "--selected-registry-shadow", REPO_ROOT, "--shadow", "--capture",
    "--session", session, "--registry", selected], { env: { ...process.env, RMD_INSTANCE_REGISTRY: undefined }, encoding: "utf8" });
  assert.equal(captured.status, 0, captured.stderr);
  const run = runRecycle("good", { stateDir: join(root, "state-root"), args: ["--selected-registry-shadow", session], unselectedRegistry: true,
    extraEnv: { HOME: root, RMD_RECYCLE_HOST_LOCK: join(root, "host.lock"), ...scratchEnv, STUB_EXTRA_MOUNTS: mounted } });
  t.after(() => {
    rmSync(run.fixtureRecordingDir, { recursive: true, force: true });
    rmSync(run.fixtureStubDir, { recursive: true, force: true });
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.calls.filter(isRun).length, 1, "the real unchanged docker launch reaches the recorder");
  assert.doesNotMatch(run.stderr, /instance_registry\.shell_shadow_unrecorded/);
  const launch = run.calls.find(isRun)!;
  assert.ok(launch.argv.includes(`${join(root, "state-root")}:/home/node/Remudero`), "the actual state mount excludes the private session");
  assert.ok(launch.argv.includes(`${scratch}/rmd/state-root/worker-homes:/home/node/rmd-scratch/worker-homes`),
    "the real scratch plan also reaches the unchanged Docker launch");
  const rows = readFileSync(session + ".observations", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.at(-1).action, "recycle");
  assert.equal(rows.at(-1).selected_outcome, "would-refuse", "missing actual selected identity cannot borrow fixture authority");
  assert.equal(rows.at(-1).publication_permission, "not-granted");
  assert.ok(!JSON.stringify(run.calls).includes(selected));
  assert.ok(!JSON.stringify(run.calls).includes(session));
});

test("a hung docker removal refuses with the pause retained and no replacement", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const run = runRecycle("rm-hang", { stateDir: state, extraEnv: { RMD_RECYCLE_DOCKER_TIMEOUT_S: "1" } });
  assert.notEqual(run.status, 0, "a docker rm that exceeds its bound must refuse");
  assert.match(run.stderr, /docker rm did not finish within 1s/);
  assert.equal(run.calls.filter(isRm).length, 1, "the removal was attempted exactly once");
  assert.equal(run.calls.filter(isRun).length, 0, "a replacement must not start after an unconfirmed removal");
  assert.ok(existsSync(join(state, "state", "PAUSE")), "the pause must remain while no replacement is running");
  assert.match(readFileSync(join(state, "state", "ledger.ndjson"), "utf8"), /recycle\.control_timeout/);
});

// ── ACCEPTANCE 3: a failed image pull refuses instead of starting the cached image ──────────────

test("W1-T1010: a failed pull refuses instead of starting the cached image", () => {
  const run = runRecycle("pull-fail");
  assert.notEqual(run.status, 0, "an authentication-rejected pull must refuse");
  assert.match(run.stderr, /REFUSING — the pull FAILED/);
  assert.equal(run.calls.filter(isStop).length, 0, "the running container must not be stopped");
  assert.equal(run.calls.filter(isRm).length, 0, "the running container must not be removed");
  assert.equal(run.calls.filter(isRun).length, 0, "NOTHING may start on the stale cached image — the exact 2026-08-18 defect");
});

test("W1-T1010: MUTANT: reinstating pull-then-run without a guard relaunches the stale cached image", () => {
  // The exact regression named in the task: a failed pull followed by a run anyway. Reinstate it by
  // deleting just the refusal's `exit 1` and prove the mutant actually falls through to `docker run`.
  const src = readFileSync(SCRIPT, "utf8");
  const anchor =
    '  echo "  failure of this exact kind silently relaunched the STALE cached image instead." >&2\n  exit 1\nfi\n';
  assert.equal(src.split(anchor).length - 1, 1, "the mutation target must be unique");
  const mutated = src.replace(
    anchor,
    '  echo "  failure of this exact kind silently relaunched the STALE cached image instead." >&2\nfi\n',
  );
  const dir = mkdtempSync(join(tmpdir(), "recycle-mutant-pull-"));
  const mutant = join(dir, "recycle-container.sh");
  writeFileSync(mutant, mutated, { mode: 0o755 });
  chmodSync(mutant, 0o755);

  const run = runRecycle("pull-fail", { scriptPath: mutant });
  assert.ok(run.calls.filter(isRun).length > 0, "the mutant must actually reach docker run, or this proves nothing about the guard");
  // …and the real script must not — restated as one property about the guard rather than two facts.
  assert.equal(runRecycle("pull-fail").calls.filter(isRun).length, 0);
});

// ── ACCEPTANCE 4: a started container on the wrong image reports a failed recycle ───────────────

test("W1-T1010: a started container on the wrong image reports a failed recycle", () => {
  const run = runRecycle("wrong-image");
  assert.notEqual(run.status, 0, "a mismatched image id must not report success");
  assert.match(run.stderr, /FAILED RECYCLE/);
  assert.match(run.stderr, /sha256:WRONGID/);
  assert.match(run.stderr, /sha256:PULLEDID/, "the digest actually pulled must be named for comparison");
  // The container DID start — this check catches a mismatch, it does not prevent the start (the
  // mismatch can only be observed after `docker run` has already happened).
  assert.ok(run.calls.filter(isRun).length > 0, "a container was started — the failure is in what it started ON");
});

// ── ACCEPTANCE 5: every blocking lock is printed and none is deleted ────────────────────────────

test("W1-T1010: every blocking lock is printed and none is deleted", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  mkdirSync(join(state, "state", "inflight"), { recursive: true });
  const drainLock = join(state, "state", "drain.lock");
  const inflightLock = join(state, "state", "inflight", "W1-T404.lock");
  writeFileSync(drainLock, JSON.stringify({ pid: 46, host: "5efb86ede91b", startedAt: "2026-08-18T22:23:40Z" }, null, 2));
  writeFileSync(
    inflightLock,
    JSON.stringify({ pid: 99, run_id: "run-xyz", host: "5efb86ede91b", startedAt: "2026-08-18T22:24:00Z" }, null, 2),
  );

  // "no-token" refuses immediately after printing — chosen so this test measures ONLY the print step,
  // never the wait/stop/rm path (which reads the same inflight dir for a different reason).
  const run = runRecycle("no-token", { stateDir: state });
  assert.notEqual(run.status, 0);
  assert.match(run.stdout, /state\/drain\.lock is PRESENT/);
  assert.match(run.stdout, /"pid": 46/, "the holder pid must be printed in full");
  assert.match(run.stdout, /5efb86ede91b/, "the holder host must be printed in full");
  assert.match(run.stdout, /W1-T404\.lock is PRESENT/);
  assert.match(run.stdout, /"pid": 99/);

  assert.ok(existsSync(drainLock), "drain.lock must still exist — this script never deletes it");
  assert.ok(existsSync(inflightLock), "the inflight lock must still exist — this script never deletes it");
  assert.deepEqual(
    JSON.parse(readFileSync(drainLock, "utf8")),
    { pid: 46, host: "5efb86ede91b", startedAt: "2026-08-18T22:23:40Z" },
    "the lock content must be byte-identical — not merely present",
  );
});

test("W1-T1010: this script never issues rm/unlink against a lock file — asserted from the source, not a fixture", () => {
  // A fixture can only prove the locks IT created survive; this proves the script contains no code
  // path that could delete one at all, for any lock this repo names.
  const src = readFileSync(SCRIPT, "utf8");
  const lines = src.split("\n").filter((l) => !l.trim().startsWith("#"));
  const deletesALock = lines.some((l) => /\brm\s+-f\s+"\$\{(DRAIN_LOCK|INFLIGHT_DIR)/.test(l) || /unlink/.test(l));
  assert.equal(deletesALock, false, "no line may unlink drain.lock or anything under the inflight dir");
});

// ── NEGATIVE CONTROL: a genuinely first-ever run (no container yet) still refuses cleanly ────────

test("NEGATIVE CONTROL: no container yet and no GH_TOKEN anywhere still refuses, not crashes", () => {
  const run = runRecycle("no-container");
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /REFUSING — no GH_TOKEN could be captured/);
});

// ── NEVER RUN FROM INSIDE THE IMAGE ──────────────────────────────────────────────────────────────

test("W1-T1010: refuses outright when the container marker is present, before anything else runs", () => {
  const marker = mkdtempSync(join(tmpdir(), "recycle-dockerenv-"));
  const markerPath = join(marker, "dockerenv");
  writeFileSync(markerPath, "");

  const run = runRecycle("good", { extraEnv: { RMD_RECYCLE_DOCKERENV_PATH: markerPath } });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /REFUSING — this is running INSIDE a container/);
  assert.equal(run.calls.length, 0, "no docker command of any kind may run once this guard fires");
});

test("W1-T1010: the real, un-overridden /.dockerenv check is still the literal source — the override is test-only plumbing", () => {
  // The override above proves the BEHAVIOUR; this proves the DEFAULT still matches the real marker,
  // so the override cannot silently change what ships when RMD_RECYCLE_DOCKERENV_PATH is unset.
  const src = readFileSync(SCRIPT, "utf8");
  assert.match(src, /DOCKERENV_PATH="\$\{RMD_RECYCLE_DOCKERENV_PATH:-\/\.dockerenv\}"/);
});

// ── W1-T1046: THE LANE-LESS PREDICATE, PROVED IN BOTH DIRECTIONS ────────────────────────────────
//
// A test that only proved "the hung one is passed" would pass identically on a script that passes
// EVERYTHING, which is the bug this replaces rather than the fix. So the decisive case runs ONE
// script invocation against a container holding BOTH a hung fix-rung worker AND a younger
// lock-holding dispatch worker, and asserts the two opposite outcomes from that single run.

test("W1-T1046: a hung fix-rung worker is passed and recorded, a lock-holding worker still refuses", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const inflightDir = join(state, "state", "inflight");
  mkdirSync(inflightDir, { recursive: true });
  // The dispatch worker's lane, held the only way a dispatch worker holds one.
  writeFileSync(
    join(inflightDir, "W1-T999.lock"),
    JSON.stringify({ pid: 501122, run_id: "run-W1-T999-1787173796831", host: "b79658d95089", startedAt: "2026-08-19T23:00:00Z" }),
  );

  const run = runRecycle("hung-plus-dispatch", { stateDir: state });

  // DIRECTION 1 — the lock is decisive: the recycle refuses and the container is untouched.
  assert.notEqual(run.status, 0, "a held lane must still refuse, however old the other worker is");
  assert.equal(run.calls.filter(isStop).length, 0, "the container must not be stopped");
  assert.equal(run.calls.filter(isRm).length, 0, "the container must not be removed");
  assert.equal(run.calls.filter(isRun).length, 0, "no replacement may start");
  assert.match(run.stderr, /W1-T999\.lock/, "the lane holder must be named in the refusal");

  // DIRECTION 2 — and the pause still comes off, so the refusal is not a second outage.
  assert.ok(!existsSync(join(state, "state", "PAUSE")), "the pause this refusal set must not survive it");
});

test("W1-T1046: a lane-less worker under the age bound is busy, not hung, and blocks the recycle", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  mkdirSync(join(state, "state", "inflight"), { recursive: true });

  const run = runRecycle("busy-fixrung", { stateDir: state });

  // ZERO inflight locks, so the OLD lock-only wait would have read "safe to proceed" and removed
  // the container out from under a live worker. It must refuse instead.
  assert.notEqual(run.status, 0, "a young lane-less worker must block the recycle");
  assert.match(run.stderr, /0 lane-holding and 1 lane-less worker\(s\) still in flight/);
  assert.match(run.stderr, /busy, not hung/, "it must be named as busy rather than silently ignored");
  assert.equal(run.calls.filter(isRm).length, 0, "the container must not be removed under a live worker");
  assert.ok(!existsSync(join(state, "state", "PAUSE")), "the pause must not survive the refusal");
});

test("a lane-less Codex worker under the age bound blocks the recycle exactly like Claude", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  mkdirSync(join(state, "state", "inflight"), { recursive: true });

  const run = runRecycle("busy-codex-fixrung", { stateDir: state });

  assert.notEqual(run.status, 0, "a young lane-less Codex worker must block the recycle");
  assert.match(run.stderr, /0 lane-holding and 1 lane-less worker\(s\) still in flight/);
  assert.equal(run.calls.filter(isRm).length, 0, "the container must not be removed under a live Codex worker");
  assert.ok(!existsSync(join(state, "state", "PAUSE")), "the pause must not survive the refusal");
});

test("W1-T4766: a live retro blocks container removal even without an inflight lock", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const run = runRecycle("live-retro", { stateDir: state });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /0 lane-holding and 1 lane-less worker\(s\) still in flight/);
  assert.match(run.stderr, /run-task\.ts retro/, "the blocking process is named");
  assert.equal(run.calls.filter(isStop).length, 0);
  assert.equal(run.calls.filter(isRm).length, 0);
  assert.ok(!existsSync(join(state, "state", "PAUSE")), "a refused recycle releases its pause");
});

test("W1-T4766: recycle proceeds after that retro exits", () => {
  const run = runRecycle("retro-then-exits");
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 lane-less worker\(s\) still in flight/);
  assert.equal(run.calls.filter(isRm).length, 1);
  assert.equal(run.calls.filter(isRun).length, 1);
});

test("W1-T1046: a hung fix-rung worker alone is passed, printed before clearing, and ledgered", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  mkdirSync(join(state, "state", "inflight"), { recursive: true });

  const run = runRecycle("hung-fixrung", { stateDir: state });

  assert.equal(run.status, 0, "a hung lane-less worker must not deadlock the recycle");
  assert.equal(run.calls.filter(isRm).length, 1, "the recycle must actually proceed");
  // PRINTED BEFORE CLEARING — the pid, the age and the predicate that fired, while /proc still exists.
  assert.match(run.stderr, /proceeding PAST lane-less worker\(s\) judged hung/);
  assert.match(run.stderr, /pid 363439\s+age 8970s/, "the pid and age must be reported");
  assert.match(run.stderr, /predicate: fix-rung shape .* AND age >= 7200s AND zero inflight locks/);
  // AND THE RECORD SURVIVES THE CONTAINER, on the bind mount the daemon already owns.
  const ledger = readFileSync(join(state, "state", "ledger.ndjson"), "utf8").trim().split("\n");
  const row = ledger.map((line) => JSON.parse(line)).find((entry) => entry.step === "recycle.hung_worker_passed");
  assert.ok(row, "the hung worker has its own durable ledger row");
  assert.equal(row.step, "recycle.hung_worker_passed");
  assert.equal(row.pid, 363439);
  assert.equal(row.age_s, 8970);
  assert.equal(row.age_bound_s, 7200);
  assert.match(row.cleaned, /daemon-side owners/, "what it did NOT clean must be stated, not implied");
});

// ── W1-T3611: A DEAD PID IN THE STILL-RUNNING TARGET CONTAINER IS RECLAIMED, A LIVE ONE STILL
//    REFUSES ─────────────────────────────────────────────────────────────────────────────────────
//
// W1-T2556 (test/a-lock-whose-container-is-gone-is-reclaimed-not-waited-on.test.ts) covers the
// container being GONE. This covers the daemon PROCESS restarting IN PLACE while its container
// keeps running — `docker inspect` on `host` then reports RUNNING, so that reclaim never fires and
// the orphaned lock blocks every recycle forever (the 2026-09-15 incident this task's own note
// records). Both fixtures below name the SAME running host as the resolved target container id
// (`376f1b205ffa`, per the docker stub's `dead-pid-live-container`/`live-pid-live-container`
// modes) — only the in-container `/proc/<pid>` probe differs, which is the ONE thing that may
// decide the outcome.

test("W1-T3611: a dead pid in the live container is reclaimed, not refused — the lock names the running target container and its /proc lacks that pid", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const inflightDir = join(state, "state", "inflight");
  mkdirSync(inflightDir, { recursive: true });
  const lockPath = join(inflightDir, "fix-branch--craigoley--remudero--run-W1-T3599.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 73, host: "376f1b205ffa", startedAt: "2026-09-15T00:00:00Z" }));

  const run = runRecycle("dead-pid-live-container", { stateDir: state });

  assert.equal(run.status, 0, `expected the recycle to proceed, got status ${run.status}: ${run.stderr}`);
  assert.equal(run.calls.filter(isRm).length, 1, "the old container must actually be replaced");
  assert.equal(run.calls.filter(isRun).length, 1, "a replacement must start");
  assert.match(run.stderr, /LIVE TARGET CONTAINER, DEAD PID \(docker exec 376f1b205ffa: \/proc\/73 ABSENT\)/);
  assert.ok(!existsSync(lockPath), "the original lock path must no longer exist there — it was MOVED, never deleted");
  const reclaimedDir = join(inflightDir, "reclaimed");
  const entries = existsSync(reclaimedDir) ? readdirSync(reclaimedDir) : [];
  assert.ok(
    entries.some((e) => e.startsWith("fix-branch--craigoley--remudero--run-W1-T3599.lock") && !e.endsWith(".reason")),
    `the moved lock must exist under ${reclaimedDir}, found: ${entries.join(", ")}`,
  );
});

test("W1-T3611: a live pid in the live container still refuses the recycle — the same host/target match, but /proc still holds that pid", () => {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const inflightDir = join(state, "state", "inflight");
  mkdirSync(inflightDir, { recursive: true });
  const lockPath = join(inflightDir, "fix-branch--craigoley--remudero--run-W1-T3608.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 73, host: "376f1b205ffa", startedAt: "2026-09-15T00:00:00Z" }));

  const run = runRecycle("live-pid-live-container", { stateDir: state });

  assert.notEqual(run.status, 0, "a lock whose pid is genuinely still alive must still refuse");
  assert.match(run.stderr, /REFUSING — 1 lane-holding/);
  assert.equal(run.calls.filter(isRm).length, 0, "the container must not be removed");
  assert.equal(run.calls.filter(isRun).length, 0, "no replacement may start");
  assert.ok(existsSync(lockPath), "a lock whose pid is still alive must never be moved");
});

// ── W1-T1069: `deploy/recycle-container.sh` NO LONGER RETYPES THE ENV BY HAND ───────────────────
//
// Before this change the script's `docker run` named exactly two variables (`GH_TOKEN`,
// `RMD_RESTART_THROTTLE_S`) and retyped `RMD_RESTART_THROTTLE_S` from the OPERATOR'S OWN SHELL
// rather than the container. A recycle against a live fleet host would have dropped four of six
// runtime variables (`RMD_FRESHNESS_RESTART_MAX`, `GH_APP_ID`, `GH_APP_INSTALLATION_ID`,
// `GH_APP_PRIVATE_KEY_PATH`) SILENTLY: `startInstallationTokenRefresh` (src/lib/github-app.ts)
// treats an unconfigured host as byte-identical to one that never had the feature, so the fleet
// would have reverted to the shared-pool PAT with nothing anywhere recording that it had.
//
// The fix is ONE declared list (deploy/runtime-env-vars.sh), read by both this script and
// deploy/host-update.sh, plus a drift check that REFUSES when the container carries a runtime
// variable the list does not name, instead of silently dropping it.

const HOST_UPDATE_SCRIPT = join(REPO_ROOT, "deploy", "host-update.sh");
const SHARED_RUNTIME_VARS_FILE = join(REPO_ROOT, "deploy", "runtime-env-vars.sh");

function printDaemonRunEnvNames(scriptPath: string = HOST_UPDATE_SCRIPT, extraEnv: Record<string, string> = {}): string[] {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}print-daemon-env-`));
  const r = spawnSync("bash", [scriptPath, "--print-daemon-run"], {
    encoding: "utf8",
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      RMD_STATE_DIR: join(dir, "state-root"),
      RMD_OP_DIR: join(dir, "op"),
      RMD_CLAUDE_DIR: join(dir, "claude"),
      RMD_CODEX_DIR: join(dir, "codex"),
      RMD_CONTAINER_CONFIG_DIR: join(dir, "config"),
      RMD_SCRATCH: "off",
      ...extraEnv,
    },
  });
  assert.equal(r.status, 0, `--print-daemon-run failed: ${r.stderr}`);
  const out = r.stdout ?? "";
  const block = out.slice(out.indexOf("docker run -d --name remudero-daemon"), out.indexOf("./bin/rmd daemon"));
  assert.ok(block.length > 0, "the daemon invocation must be present in --print-daemon-run output");
  return [...block.matchAll(/-e\s+([A-Z_][A-Z0-9_]*)(?==|\s|$)/g)].map((m) => m[1]);
}

/** Extract a bash array literal's elements by name, tolerant of either single- or multi-line form. */
function extractBashArray(src: string, varName: string): string[] {
  const re = new RegExp(`${varName}=\\(([\\s\\S]*?)\\)`);
  const m = src.match(re);
  assert.ok(m, `${varName}=(...) must be present in the source`);
  return m![1]
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

test("W1-T1069: an undeclared runtime variable makes the recycle refuse and name it", () => {
  const run = runRecycle("undeclared-var");
  assert.notEqual(run.status, 0, "a runtime variable this recycle does not declare must refuse");
  assert.match(
    run.stderr,
    /REFUSING — remudero-daemon carries a runtime variable this recycle does not declare/,
  );
  assert.match(run.stderr, /SOME_UNKNOWN_VAR/, "the undeclared variable must be NAMED, not merely flagged");
  assert.equal(run.calls.filter(isStop).length, 0, "the container must not be stopped");
  assert.equal(run.calls.filter(isRm).length, 0, "the container must not be removed");
  assert.equal(run.calls.filter(isRun).length, 0, "no replacement may start");
});

test("a recycle starts the image it tested when a newer one takes the tag during its wait", () => {
  // 2026-12-23, 25 and 30: a build published during the wait, another recycle on the host pulled it, and the
  // launch by tag started that image. The container ran, but the recycle ended as failed.
  const run = runRecycle("tag-moved-in-wait");
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /FAILED RECYCLE/);
  const launch = run.calls.filter((c) => isRun(c) && c.argv.includes("-d")).at(-1);
  assert.ok(launch, "a replacement must start");
  assert.equal(launch.argv[launch.argv.indexOf("./bin/rmd") - 1], "sha256:PULLEDID", "the launch names the tested image, not the tag");
});

test("an image env read from the container's own image survives another instance moving the shared tag", () => {
  // 2026-10-07 Node 24 rollout: site recycled first and its pull moved `remudero:latest`; console
  // and core then read NODE_VERSION through the moved tag, saw 22.22.3 != 24.21.0, and refused.
  const run = runRecycle("tag-moved");
  assert.doesNotMatch(run.stderr, /carries a runtime variable this recycle does not declare/);
  assert.ok(run.calls.filter(isRun).length > 0, "the recycle proceeds to a replacement");
  const envRead = run.calls.find((c) => c.bin === "docker" && c.argv[0] === "image" && c.argv.some((a) => a.includes("Config.Env")));
  assert.equal(envRead?.argv.at(-1), "sha256:PULLEDID", "the image env is read by the container's resolved image id, not its tag");
});

test("a derived scratch variable is regenerated by the launch, so the recycle accepts it", () => {
  const run = runRecycle("derived-var");
  assert.doesNotMatch(run.stderr, /carries a runtime variable this recycle does not declare/);
  assert.ok(run.calls.filter(isRun).length > 0, "the recycle proceeds to a replacement");
});

test("W1-T1069: MUTANT: dropping the drift-check refusal lets an undeclared variable through silently", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const anchor =
    '  echo "  been touched." >&2\n    exit 1\n  fi\n';
  assert.equal(src.split(anchor).length - 1, 1, "the mutation target must be unique");
  const dir = mkdtempSync(join(tmpdir(), "recycle-mutant-drift-"));
  const mutant = join(dir, "recycle-container.sh");
  writeFileSync(mutant, src.replace(anchor, '  echo "  been touched." >&2\n  fi\n'), { mode: 0o755 });
  chmodSync(mutant, 0o755);

  const run = runRecycle("undeclared-var", { scriptPath: mutant });
  assert.ok(run.calls.filter(isRun).length > 0, "the mutant must actually reach docker run, or this proves nothing about the guard");
  assert.equal(runRecycle("undeclared-var").calls.filter(isRun).length, 0, "and the real script must not");
});

test("W1-T1069: image-supplied variables are not re-passed by the recycle", () => {
  const run = runRecycle("good");
  assert.equal(run.status, 0, `expected success, got ${run.status}: ${run.stderr}`);
  const runCall = run.calls.filter(isRun)[0];
  assert.ok(runCall, "a docker run call must have happened");
  const eNames: string[] = [];
  for (let i = 0; i < runCall.argv.length; i++) {
    if (runCall.argv[i] === "-e") eNames.push(runCall.argv[i + 1].split("=")[0]);
  }
  for (const imageVar of ["PATH", "NODE_VERSION", "YARN_VERSION", "HOME", "DISABLE_AUTOUPDATER"]) {
    assert.ok(!eNames.includes(imageVar), `${imageVar} belongs to the image — it must never be re-passed via -e`);
  }
  // GLIBC_TUNABLES is the resource policy's own name (operator ruling 2026-10-19), set at every launch.
  assert.deepEqual(
    [...eNames].sort(),
    [...Object.keys(DECLARED_RUNTIME_FIXTURE).filter(name => !/^RMD_INSTANCE_REGISTRY_(DIGEST|FILE_BINDING)$/.test(name)), "GLIBC_TUNABLES", "RMD_SERVE_API_URL"].sort(),
    "only the declared runtime names and the policy's own may be passed, and every one of them must be",
  );
});

test("W1-T1069: a runtime value shadowing an image name is preserved", () => {
  // The IMAGE (contrived, for this fixture) bakes GH_APP_ID=image-baked-appid; the CONTAINER
  // overrides it to GH_APP_ID=real-appid. A name-only diff would call GH_APP_ID "unchanged from
  // the image" and this recycle would silently revert the override — GH_APP_ID is declared, so it
  // must instead be captured straight off the container and carried through untouched.
  const run = runRecycle("shadow-declared");
  assert.equal(run.status, 0, `expected success, got ${run.status}: ${run.stderr}`);
  const runCall = run.calls.filter(isRun)[0];
  assert.ok(runCall, "a docker run call must have happened");
  assert.ok(runCall.argv.includes("GH_APP_ID=real-appid"), "the container's own (shadowed) value must win");
  assert.ok(!runCall.argv.includes("GH_APP_ID=image-baked-appid"), "the image's baked value must never surface");
});

test("W1-T1069: the throttle variable is captured from the container", () => {
  // The invoking shell claims 999; the CONTAINER's own RMD_RESTART_THROTTLE_S is the "good" fixture
  // (300). Before this change the script read RMD_RESTART_THROTTLE_S from the SHELL unconditionally
  // (`"${RMD_RESTART_THROTTLE_S:-}"`), so 999 would have won even with a container running.
  const run = runRecycle("good", { extraEnv: { RMD_RESTART_THROTTLE_S: "999" } });
  assert.equal(run.status, 0, `expected success, got ${run.status}: ${run.stderr}`);
  const runCall = run.calls.filter(isRun)[0];
  assert.ok(runCall, "a docker run call must have happened");
  assert.ok(runCall.argv.includes(`RMD_RESTART_THROTTLE_S=${DECLARED_RUNTIME_FIXTURE.RMD_RESTART_THROTTLE_S}`), "the container's own value must win");
  assert.ok(!runCall.argv.includes("RMD_RESTART_THROTTLE_S=999"), "the operator's shell value must not be retyped over a live container");
});

test("W1-T1069: when the image env cannot be read, the drift check is SKIPPED, not assumed clean and not a refusal", () => {
  const run = runRecycle("image-env-unknown");
  assert.equal(run.status, 0, `a skipped drift check must not block a healthy recycle: ${run.stderr}`);
  assert.match(run.stderr, /NOTE — could not read remudero-daemon's own image env.*skipped/);
  assert.ok(run.calls.filter(isRun).length > 0, "the recycle must still proceed");
});

test("W1-T1069: the printed daemon run carries every declared variable", () => {
  const names = printDaemonRunEnvNames();
  for (const declared of Object.keys(DECLARED_RUNTIME_FIXTURE)) {
    assert.ok(names.includes(declared), `--print-daemon-run must pass ${declared} through; got ${JSON.stringify(names)}`);
  }
});

test("W1-T1069: MUTANT: dropping a passthrough line from host-update.sh's printed block is caught", () => {
  const src = readFileSync(HOST_UPDATE_SCRIPT, "utf8");
  const line = '    -e GH_APP_ID="\\${GH_APP_ID:-}" \\\\\n';
  assert.equal(src.split(line).length - 1, 1, "the mutation target must be unique");
  const dir = mkdtempSync(join(tmpdir(), "rmd-host-update-mutant-appid-"));
  const mutant = join(dir, "host-update.sh");
  writeFileSync(mutant, src.replace(line, ""), { mode: 0o755 });
  chmodSync(mutant, 0o755);

  const mutantNames = printDaemonRunEnvNames(mutant);
  assert.ok(!mutantNames.includes("GH_APP_ID"), "the mutant must really drop GH_APP_ID");
  assert.ok(printDaemonRunEnvNames().includes("GH_APP_ID"), "the real script must still carry it");
});

test("W1-T1069: both scripts read the same declared name list", () => {
  const sharedSrc = readFileSync(SHARED_RUNTIME_VARS_FILE, "utf8");
  const recycleSrc = readFileSync(SCRIPT, "utf8");
  const hostUpdateSrc = readFileSync(HOST_UPDATE_SCRIPT, "utf8");

  const sharedNames = extractBashArray(sharedSrc, "RMD_DAEMON_RUNTIME_ENV_VARS");
  assert.deepEqual([...sharedNames].sort(), Object.keys(DECLARED_RUNTIME_FIXTURE).sort(), "this suite's own fixture must match deploy/runtime-env-vars.sh");

  // Both scripts SOURCE the shared file (not merely carry a matching fallback) — this is what
  // makes "forgetting one" impossible rather than merely unlikely (design i).
  assert.match(recycleSrc, /source "\$\{RUNTIME_ENV_VARS_FILE\}"/, "recycle-container.sh must source the shared list");
  assert.match(hostUpdateSrc, /source "\$\{RUNTIME_ENV_VARS_FILE\}"/, "host-update.sh must source the shared list");
  assert.match(recycleSrc, /RUNTIME_ENV_VARS_FILE=.*runtime-env-vars\.sh/, "recycle-container.sh must point at deploy/runtime-env-vars.sh");
  assert.match(hostUpdateSrc, /RUNTIME_ENV_VARS_FILE=.*runtime-env-vars\.sh/, "host-update.sh must point at deploy/runtime-env-vars.sh");

  // Each script's inline fallback (used only when copied away from its sibling — see the MUTANT
  // fixtures throughout this file) must not itself have drifted from the real list.
  const recycleFallback = extractBashArray(recycleSrc, "RMD_DAEMON_RUNTIME_ENV_VARS");
  const hostUpdateFallback = extractBashArray(hostUpdateSrc, "RMD_DAEMON_RUNTIME_ENV_VARS");
  assert.deepEqual([...recycleFallback].sort(), [...sharedNames].sort(), "recycle-container.sh's fallback array must match deploy/runtime-env-vars.sh");
  assert.deepEqual([...hostUpdateFallback].sort(), [...sharedNames].sort(), "host-update.sh's fallback array must match deploy/runtime-env-vars.sh");

  assert.deepEqual(printDaemonRunEnvNames().sort(), [...sharedNames].sort(), "the default scratch-off launch must carry exactly the retained names");
});

test("The printed daemon launch includes derived names only with usable scratch mounts", () => {
  const sharedSrc = readFileSync(SHARED_RUNTIME_VARS_FILE, "utf8");
  const sharedNames = extractBashArray(sharedSrc, "RMD_DAEMON_RUNTIME_ENV_VARS");

  // With scratch mounted and enabled, the launch prints retained and mount-derived variables.
  // Compare both lists exactly, without widening the retained-variable contract checked above.
  const scratch = scratchFixture();
  const printedNames = printDaemonRunEnvNames(HOST_UPDATE_SCRIPT, scratch.env);
  const derivedNames = extractBashArray(sharedSrc, "RMD_DERIVED_RUNTIME_ENV_VARS");
  const expectedPrintedNames = [...sharedNames, ...derivedNames];
  assert.equal(new Set(expectedPrintedNames).size, expectedPrintedNames.length, "retained and derived names must be distinct");
  assert.deepEqual([...printedNames].sort(), expectedPrintedNames.sort(), "the printed launch names must match both declared lists exactly");
  for (const extraEnv of [
    { ...scratch.env, RMD_SCRATCH: "off" },
    { ...scratch.env, RMD_SCRATCH_MOUNTS_FILE: join(scratch.root, "no-mounts-table") },
  ]) {
    assert.deepEqual(
      printDaemonRunEnvNames(HOST_UPDATE_SCRIPT, extraEnv).sort(),
      [...sharedNames].sort(),
      "without usable scratch mounts the printed launch must carry exactly the retained names",
    );
  }
});

test("Git author names stay declared across every recycle surface", () => {
  const sharedSrc = readFileSync(SHARED_RUNTIME_VARS_FILE, "utf8");
  const recycleSrc = readFileSync(SCRIPT, "utf8");
  const hostUpdateSrc = readFileSync(HOST_UPDATE_SCRIPT, "utf8");
  const expected = ["RMD_GIT_AUTHOR_NAME", "RMD_GIT_AUTHOR_EMAIL"];

  const sharedNames = extractBashArray(sharedSrc, "RMD_DAEMON_RUNTIME_ENV_VARS");
  const recycleFallback = extractBashArray(recycleSrc, "RMD_DAEMON_RUNTIME_ENV_VARS");
  const hostUpdateFallback = extractBashArray(hostUpdateSrc, "RMD_DAEMON_RUNTIME_ENV_VARS");
  const printedNames = printDaemonRunEnvNames();

  for (const name of expected) {
    assert.ok(sharedNames.includes(name), `deploy/runtime-env-vars.sh must declare ${name}`);
    assert.ok(recycleFallback.includes(name), `recycle-container.sh fallback must declare ${name}`);
    assert.ok(hostUpdateFallback.includes(name), `host-update.sh fallback must declare ${name}`);
    assert.ok(printedNames.includes(name), `--print-daemon-run must pass ${name} through`);
  }
});

test("a first recycle seeds Git author overrides from the shell", () => {
  const authorName = "Shell Seeded Author";
  const authorEmail = "shell-seeded-author@example.com";
  const run = runRecycle("git-author-shell-seed", {
    extraEnv: {
      RMD_GIT_AUTHOR_NAME: authorName,
      RMD_GIT_AUTHOR_EMAIL: authorEmail,
    },
  });

  assert.equal(run.status, 0, `expected success, got ${run.status}: ${run.stderr}`);
  const runCall = run.calls.filter(isRun)[0];
  assert.ok(runCall, "a docker run call must have happened");
  assert.ok(runCall.argv.includes(`RMD_GIT_AUTHOR_NAME=${authorName}`), "the shell author name must seed the replacement container");
  assert.ok(runCall.argv.includes(`RMD_GIT_AUTHOR_EMAIL=${authorEmail}`), "the shell author email must seed the replacement container");
});

test("a live Git author override outranks the shell on recycle", () => {
  const run = runRecycle("git-author-live", {
    extraEnv: {
      RMD_GIT_AUTHOR_NAME: "Conflicting Shell Author",
      RMD_GIT_AUTHOR_EMAIL: "conflicting-shell-author@example.com",
    },
  });

  assert.equal(run.status, 0, `expected success, got ${run.status}: ${run.stderr}`);
  const runCall = run.calls.filter(isRun)[0];
  assert.ok(runCall, "a docker run call must have happened");
  assert.ok(runCall.argv.includes("RMD_GIT_AUTHOR_NAME=Live Container Author"), "the live author name must win");
  assert.ok(runCall.argv.includes("RMD_GIT_AUTHOR_EMAIL=live-container-author@example.com"), "the live author email must win");
  assert.ok(!runCall.argv.includes("RMD_GIT_AUTHOR_NAME=Conflicting Shell Author"), "the shell author name must not replace the live value");
  assert.ok(!runCall.argv.includes("RMD_GIT_AUTHOR_EMAIL=conflicting-shell-author@example.com"), "the shell author email must not replace the live value");
});

test("Git author override values never reach recycle output", () => {
  const authorName = "Output Hidden Author";
  const authorEmail = "output-hidden-author@example.com";
  const run = runRecycle("git-author-shell-seed", {
    extraEnv: {
      RMD_GIT_AUTHOR_NAME: authorName,
      RMD_GIT_AUTHOR_EMAIL: authorEmail,
    },
  });

  assert.equal(run.status, 0, `expected success, got ${run.status}: ${run.stderr}`);
  assert.match(run.stdout, /RMD_GIT_AUTHOR_NAME/);
  assert.match(run.stdout, /RMD_GIT_AUTHOR_EMAIL/);
  assert.doesNotMatch(run.stdout, new RegExp(authorName));
  assert.doesNotMatch(run.stdout, new RegExp(authorEmail));
  assert.doesNotMatch(run.stderr, new RegExp(authorName));
  assert.doesNotMatch(run.stderr, new RegExp(authorEmail));
});

test("the openweight API key is declared on every recycle surface", () => {
  // W1-T3603. The name must reach ALL FOUR surfaces or an operator who follows W1-T3569's
  // handoff arms recycle-container.sh's undeclared-runtime-variable refusal — `exit 1`, nothing
  // touched — on every subsequent recycle, the supervisor's own included. Asserted per-surface
  // rather than by whole-list equality so a failure names which surface was missed.
  const sharedSrc = readFileSync(SHARED_RUNTIME_VARS_FILE, "utf8");
  const recycleSrc = readFileSync(SCRIPT, "utf8");
  const hostUpdateSrc = readFileSync(HOST_UPDATE_SCRIPT, "utf8");
  const name = "RMD_OPENWEIGHT_API_KEY";

  assert.ok(extractBashArray(sharedSrc, "RMD_DAEMON_RUNTIME_ENV_VARS").includes(name), `deploy/runtime-env-vars.sh must declare ${name}`);
  assert.ok(extractBashArray(recycleSrc, "RMD_DAEMON_RUNTIME_ENV_VARS").includes(name), `recycle-container.sh's fallback must declare ${name}`);
  assert.ok(extractBashArray(hostUpdateSrc, "RMD_DAEMON_RUNTIME_ENV_VARS").includes(name), `host-update.sh's fallback must declare ${name}`);
  assert.ok(printDaemonRunEnvNames().includes(name), `--print-daemon-run must pass ${name} through`);

  // NAME ONLY — deploy/runtime-env-vars.sh's own header forbids a token or a path to one living
  // in this repo, and that property is what makes declaring a CREDENTIAL here safe at all.
  assert.doesNotMatch(sharedSrc, /RMD_OPENWEIGHT_API_KEY\s*=/, "the shared list must name the key, never assign it a value");
});

test("Foundry endpoint and key survive every daemon recycle surface without printing the key", () => {
  const sharedSrc = readFileSync(SHARED_RUNTIME_VARS_FILE, "utf8");
  const recycleSrc = readFileSync(SCRIPT, "utf8");
  const hostUpdateSrc = readFileSync(HOST_UPDATE_SCRIPT, "utf8");
  for (const name of ["RMD_FOUNDRY_CLAUDE_ENDPOINT", "RMD_FOUNDRY_CLAUDE_API_KEY"]) {
    assert.ok(extractBashArray(sharedSrc, "RMD_DAEMON_RUNTIME_ENV_VARS").includes(name));
    assert.ok(extractBashArray(recycleSrc, "RMD_DAEMON_RUNTIME_ENV_VARS").includes(name));
    assert.ok(extractBashArray(hostUpdateSrc, "RMD_DAEMON_RUNTIME_ENV_VARS").includes(name));
    assert.ok(printDaemonRunEnvNames().includes(name));
  }
  const run = runRecycle("happy");
  assert.equal(run.status, 0, run.stderr);
  const runCall = run.calls.filter(isRun)[0];
  assert.ok(runCall);
  assert.ok(runCall.argv.includes("RMD_FOUNDRY_CLAUDE_ENDPOINT=https://foundry.example.test/anthropic"));
  assert.ok(runCall.argv.includes("RMD_FOUNDRY_CLAUDE_API_KEY=foundry-key-fixture-6b84d2"));
  assert.doesNotMatch(run.stdout + run.stderr, /foundry-key-fixture-6b84d2/);
});

test("the openweight API key value never reaches recycle output", () => {
  // W1-T3728. The durable host key must reach the replacement without ever entering an
  // operator's scrollback or journald. The fixture value is distinctive for a verbatim check.
  const secret = "durable-openweight-key-fixture-5c82a1";
  const run = runRecycle("happy");

  assert.equal(run.status, 0, `expected success, got ${run.status}: ${run.stderr}`);
  const runCall = run.calls.filter(isRun)[0];
  assert.ok(runCall, "a docker run call must have happened");
  assert.ok(runCall.argv.includes(`RMD_OPENWEIGHT_API_KEY=${secret}`), "the key must be carried into the replacement container");

  assert.doesNotMatch(run.stdout, new RegExp(secret), "the key value must never reach stdout");
  assert.doesNotMatch(run.stderr, new RegExp(secret), "the key value must never reach stderr");
});

test("W1-T3728: a durable mode-0600 host key replaces an outgoing container value, while a missing or broad key refuses before mutation", () => {
  const missing = runRecycle("good", { extraEnv: { RMD_OPENWEIGHT_API_KEY_PATH: join(tmpdir(), "no-such-cash-key") } });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /durable Azure cash key is absent or unsafe/);
  assert.equal(missing.calls.filter(isPull).length, 0, "key refusal must happen before pull");
  assert.equal(missing.calls.filter(isStop).length, 0, "key refusal must happen before stop");
  assert.equal(missing.calls.filter(isRun).length, 0, "key refusal must happen before run");

  const broadPath = join(mkdtempSync(join(tmpdir(), "rmd-cash-key-broad-")), "key");
  writeFileSync(broadPath, "broad-key\n", { mode: 0o644 });
  chmodSync(broadPath, 0o644);
  const broad = runRecycle("good", { extraEnv: { RMD_OPENWEIGHT_API_KEY_PATH: broadPath } });
  assert.notEqual(broad.status, 0);
  assert.match(broad.stderr, /durable Azure cash key is absent or unsafe/);
  assert.equal(broad.calls.filter(isPull).length, 0, "unsafe mode must refuse before pull");
});

test("W1-T3728: MUTANT: removing the durable-key refusal reaches pull and docker run", () => {
  const source = readFileSync(SCRIPT, "utf8");
  const modeAnchor = '    exit 1\n  fi\n  CASH_KEY_LINES="$(awk';
  const mutated = source.replace(modeAnchor, '    :\n  fi\n  CASH_KEY_LINES="$(awk');
  assert.notEqual(mutated, source, "the durable-key refusal must be a real mutation target");
  const mutant = join(mkdtempSync(join(tmpdir(), "rmd-recycle-cash-key-mutant-")), "recycle-container.sh");
  writeFileSync(mutant, mutated, { mode: 0o755 });
  chmodSync(mutant, 0o755);
  const broadPath = join(mkdtempSync(join(tmpdir(), "rmd-cash-key-mutant-")), "key");
  writeFileSync(broadPath, "mutant-key\n", { mode: 0o644 });
  chmodSync(broadPath, 0o644);
  const run = runRecycle("good", { scriptPath: mutant, extraEnv: { RMD_OPENWEIGHT_API_KEY_PATH: broadPath } });
  assert.ok(run.calls.filter(isPull).length > 0, "the mutant must reach pull or the refusal is not load-bearing");
  assert.ok(run.calls.filter(isRun).length > 0, "the mutant must reach run or the refusal is not load-bearing");
});

test("W1-T1069: MUTANT: a fallback array edited out of sync with deploy/runtime-env-vars.sh is caught", () => {
  // Proves the consistency test above actually discriminates, rather than passing on any six names.
  const recycleSrc = readFileSync(SCRIPT, "utf8");
  const mutated = recycleSrc.replace(
    "RMD_DAEMON_RUNTIME_ENV_VARS=(GH_TOKEN RMD_RESTART_THROTTLE_S RMD_FRESHNESS_RESTART_MAX GH_APP_ID GH_APP_INSTALLATION_ID GH_APP_PRIVATE_KEY_PATH RMD_GIT_AUTHOR_NAME RMD_GIT_AUTHOR_EMAIL NODE_OPTIONS RMD_OPENWEIGHT_API_KEY RMD_CASH_EASTUS_API_KEY RMD_FOUNDRY_CLAUDE_ENDPOINT RMD_FOUNDRY_CLAUDE_API_KEY RMD_INSTANCE_REGISTRY RMD_INSTANCE_REGISTRY_DIGEST RMD_INSTANCE_REGISTRY_FILE_BINDING RMD_SPAWN_HELPER)",
    "RMD_DAEMON_RUNTIME_ENV_VARS=(GH_TOKEN RMD_RESTART_THROTTLE_S)",
  );
  assert.notEqual(mutated, recycleSrc, "the mutation target must actually be present and unique");
  const mutantFallback = extractBashArray(mutated, "RMD_DAEMON_RUNTIME_ENV_VARS");
  const sharedNames = extractBashArray(readFileSync(SHARED_RUNTIME_VARS_FILE, "utf8"), "RMD_DAEMON_RUNTIME_ENV_VARS");
  assert.notDeepEqual([...mutantFallback].sort(), [...sharedNames].sort(), "a drifted fallback must actually differ, or this proves nothing");
});

/** A scratch root the fixture declares mounted (deploy/scratch-mounts.sh reads the mounts table). */
function scratchFixture(): { root: string; env: Record<string, string> } {
  const base = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-scratch-`));
  const root = join(base, "nvme");
  mkdirSync(root);
  writeFileSync(join(base, "mounts"), `/dev/nvme1n1 ${root} ext4 rw 0 0\n`);
  return { root, env: { RMD_SCRATCH: "on", RMD_SCRATCH_ROOT: root, RMD_SCRATCH_MOUNTS_FILE: join(base, "mounts") } };
}

test("a switched-on daemon recycle binds the rebuildable dirs to scratch and its runtime contract checks them", () => {
  const scratch = scratchFixture();
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const key = state.split("/").pop()!;
  const base = join(scratch.root, "rmd", key);
  const binds: Array<[string, string]> = [
    [join(base, "worktrees"), "/home/node/Remudero/worktrees"],
    [join(base, "tmp"), "/home/node/Remudero/tmp"],
    [join(base, "remudero-coverage"), "/home/node/Remudero/.remudero-coverage"],
    [join(base, "repos"), "/home/node/Remudero/repos"],
    [join(base, "repos-coverage"), "/home/node/Remudero/repos/.remudero-coverage"],
    [join(base, "state-trees", "proof-dependency-seeds"), "/home/node/Remudero/state/proof-dependency-seeds"],
    [join(base, "state-trees", "daemon-slots"), "/home/node/Remudero/state/daemon-slots"],
    [join(base, "read-model"), "/home/node/rmd-scratch/read-model"],
    [join(base, "worker-homes"), "/home/node/rmd-scratch/worker-homes"],
    // W1-T6090: one host-wide dir, not per state key, so the runtime contract checks it too.
    [join(scratch.root, "rmd", "test-slots"), "/home/node/rmd-scratch/test-slots"],
    // W1-T14483: its queue sibling, so a container waiter can file its arrival ticket.
    [join(scratch.root, "rmd", "test-slots.queue"), "/home/node/rmd-scratch/test-slots.queue"],
    [join(base, "containers", "remudero-daemon", "tmp"), "/tmp"],
  ];
  const containerTmp = binds[binds.length - 1][0];
  mkdirSync(containerTmp, { recursive: true });
  writeFileSync(join(containerTmp, "left-by-the-old-container"), "x");
  const mounted = binds.map(([src, dest]) => `${src}\t${dest}\ttrue`).join("\n");
  const run = runRecycle("good", { stateDir: state, extraEnv: { ...scratch.env, STUB_EXTRA_MOUNTS: mounted } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const argv = run.calls.find(isRun)?.argv ?? [];
  for (const [src, dest] of binds) assert.ok(argv.includes(`${src}:${dest}`), `bound ${dest}: ${argv.join(" ")}`);
  assert.ok(argv.includes("RMD_READ_MODEL_DB_DIR=/home/node/Remudero/state:/home/node/rmd-scratch/read-model"));
  assert.ok(argv.includes("RMD_WORKER_HOME_DIR=/home/node/Remudero:/home/node/rmd-scratch/worker-homes"), "the daemon's worker homes follow their bind");
  assert.ok(argv.includes("RMD_TEST_SLOT_DIR=/home/node/rmd-scratch/test-slots"), "the daemon's test runs find the host-wide slot");
  for (const [src] of binds) assert.ok(existsSync(src), `created ${src}`);
  assert.deepEqual(readdirSync(containerTmp), [], "the new container starts with an empty /tmp, as a new container always did");
  assert.deepEqual(readFileSync(join(state, ".scratch-mounts"), "utf8").trim().split("\n"), binds.map(([src]) => src).sort(), "the boot-time restore list names every bound dir");

  const unbound = runRecycle("good", { stateDir: mkdtempSync(join(tmpdir(), "recycle-state-")), extraEnv: scratch.env });
  assert.notEqual(unbound.status, 0, "a container that came up without the scratch binds fails the runtime contract");
  assert.match(unbound.stdout + unbound.stderr, /FAILED RUNTIME CONTRACT/);
});

test("a recycle with scratch off or an unmounted scratch root launches exactly as before", () => {
  const scratch = scratchFixture();
  const off = runRecycle("good", { extraEnv: { ...scratch.env, RMD_SCRATCH: "off" } });
  assert.equal(off.status, 0, off.stderr);
  assert.ok(!(off.calls.find(isRun)?.argv ?? []).some((a) => a.includes("rmd-scratch") || a.includes(scratch.root)), "no scratch bind while switched off");
  assert.match(off.stdout, /scratch mounts off/);
  const unmounted = runRecycle("good", { extraEnv: { ...scratch.env, RMD_SCRATCH_MOUNTS_FILE: join(scratch.root, "no-mounts-table") } });
  assert.equal(unmounted.status, 0, unmounted.stderr);
  assert.ok(!(unmounted.calls.find(isRun)?.argv ?? []).some((a) => a.includes(scratch.root)), "an unmounted scratch root is never bound");
  assert.match(unmounted.stdout, /scratch mounts NOT USED .* is not a mounted filesystem/);
});

// ── W1-T12293: the daemon container keeps its Claude account file ───────────────────────────────

const ACCOUNT_SIDE = "/home/node/.rmd-claude-account.json";

test("W1-T12293 criterion 3: a host account file is mounted read-only at the side path, and the runtime contract checks it", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-account-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claude = join(root, "claude");
  mkdirSync(claude);
  const account = `${claude}.json`;
  writeFileSync(account, "{}\n");
  const run = runRecycle("good", { extraEnv: { RMD_CLAUDE_DIR: claude, STUB_EXTRA_MOUNTS: `${account}\t${ACCOUNT_SIDE}\tfalse` } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const argv = run.calls.find(isRun)?.argv ?? [];
  assert.ok(argv.includes(`${account}:${ACCOUNT_SIDE}:ro`), argv.join(" "));
  assert.ok(argv.includes(`${claude}:/home/node/.claude`), "the directory mount is unchanged");
  const unbound = runRecycle("good", { extraEnv: { RMD_CLAUDE_DIR: claude } });
  assert.notEqual(unbound.status, 0, "a container that came up without the account file mount fails the runtime contract");
  assert.match(unbound.stdout + unbound.stderr, /FAILED RUNTIME CONTRACT/);
  const writable = runRecycle("good", { extraEnv: { RMD_CLAUDE_DIR: claude, STUB_EXTRA_MOUNTS: `${account}\t${ACCOUNT_SIDE}\ttrue` } });
  assert.notEqual(writable.status, 0, "a writable account file mount fails the runtime contract");
});

test("W1-T12293 criterion 4: a host with no account file recycles as before and prints a note", () => {
  const run = runRecycle("good");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(!(run.calls.find(isRun)?.argv ?? []).some((a) => a.includes(ACCOUNT_SIDE)), "no account file mount");
  assert.match(run.stdout + run.stderr, /NOTE — no Claude account file at \S*claude\.json/);
});

// ── W1-T4197: a recycle never lifts a pause it did not write ────────────────────────────────────

const OPERATOR_PAUSE = JSON.stringify({ reason: "operator hold: investigating deploy/recycle-container.sh", requestedAt: "2026-10-01T00:00:00.000Z", pid: 4242, host: "op-host" });

function stateWithPause(body: string): { state: string; pausePath: string } {
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  mkdirSync(join(state, "state"), { recursive: true });
  const pausePath = join(state, "state", "PAUSE");
  writeFileSync(pausePath, body);
  return { state, pausePath };
}

test("W1-T4197: a recycle leaves an operators earlier pause in place", () => {
  // A recycle that completes: the operator's PAUSE survives byte for byte and is never overwritten.
  const done = stateWithPause(OPERATOR_PAUSE);
  const ok = runRecycle("good", { stateDir: done.state });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readFileSync(done.pausePath, "utf8"), OPERATOR_PAUSE, "the operator's pause must be untouched");
  assert.doesNotMatch(ok.stdout, /PAUSE engaged —/, "the recycle must not claim it engaged a pause it did not write");
  // A recycle that refuses on a live worker: the refusal path removes only its own pause, so this one stays too.
  const refused = stateWithPause(OPERATOR_PAUSE);
  mkdirSync(join(refused.state, "state", "inflight"), { recursive: true });
  writeFileSync(join(refused.state, "state", "inflight", "W1-T404.lock"), JSON.stringify({ pid: 123, run_id: "run-abc", host: "5efb86ede91b", startedAt: "2026-08-18T22:00:00Z" }));
  const refusal = runRecycle("good", { stateDir: refused.state });
  assert.notEqual(refusal.status, 0, "a worker still in flight past the bounded wait must refuse");
  assert.equal(readFileSync(refused.pausePath, "utf8"), OPERATOR_PAUSE, "a refusal must not delete the operator's pause");
});

test("W1-T4197: a recycle removes only the pause it wrote", () => {
  // Its own pause (no earlier one): written with the recycle's marker, and gone after the recycle.
  const own = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const ok = runRecycle("good", { stateDir: own });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /PAUSE engaged —/);
  assert.ok(!existsSync(join(own, "state", "PAUSE")), "the pause the recycle wrote must be cleared");
  // A leftover from a crashed earlier recycle names this script, so it is the recycle's to supersede.
  const stale = stateWithPause(JSON.stringify({ reason: "container recycle (deploy/recycle-container.sh)", requestedAt: "2026-09-01T00:00:00.000Z", pid: 1, host: "old" }));
  const superseded = runRecycle("good", { stateDir: stale.state });
  assert.equal(superseded.status, 0, superseded.stderr);
  assert.ok(!existsSync(stale.pausePath), "a stale recycle pause is the recycle's own and is cleared");
  // An operator who replaces the recycle's pause mid-run keeps theirs: the recycle's text no longer matches.
  const swapped = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const run = runRecycle("pause-swapped", { stateDir: swapped });
  assert.equal(run.status, 0, run.stderr);
  assert.match(readFileSync(join(swapped, "state", "PAUSE"), "utf8"), /operator hold/, "a pause that is no longer the recycle's must survive");
  assert.match(run.stderr, /PAUSE not removed/, "and the skipped removal must be visible");
});

// ── W1-T4198: a recycle --instance carries the registry's app and heap fields into the container ──

/** Run `--instance fixture` against a one-record registry whose optional fields are `extra`. */
function runInstance(extra: string[], mode = "good", opts: RunOpts = {}): Run {
  const root = opts.instanceRoot ?? mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-instance-`));
  const dirs = { state: join(root, "state"), claude: join(root, "claude"), codex: join(root, "codex"), config: join(root, "config") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  // These pre-existing tests exercise the unselected public grammar and exact legacy lifecycle.
  // Private selection now has independent image/identity checks, covered by the selected fixtures above.
  const scriptPath = opts.scriptPath ?? join(root, "deploy", "recycle-container.sh");
  const scriptRoot = join(dirname(scriptPath), "..");
  assert.notEqual(resolve(scriptRoot), resolve(REPO_ROOT), "never write a fixture registry into the maintained checkout");
  mkdirSync(dirname(scriptPath), { recursive: true });
  if (!opts.scriptPath) cpSync(join(REPO_ROOT, "deploy"), dirname(scriptPath), { recursive: true });
  mkdirSync(join(scriptRoot, ".remudero"), { recursive: true });
  const registry = join(scriptRoot, ".remudero", "daemon-instances.yaml");
  const record = [
    "instances:",
    "  fixture:",
    "    repo: remudero",
    "    github_repo: owner/remudero",
    `    state_dir: ${dirs.state}`,
    "    container_name: remudero-fixture",
    "    image: test-registry.azurecr.io/remudero:latest",
    `    claude_dir: ${dirs.claude}`,
    `    codex_dir: ${dirs.codex}`,
    `    container_config_dir: ${dirs.config}`,
    ...extra.map((l) => `    ${l}`),
  ];
  writeFileSync(registry, `${record.join("\n")}\n`);
  return runRecycle(mode, {
    ...opts,
    scriptPath,
    unselectedRegistry: true,
    args: ["--instance", "fixture"],
    stateDir: dirs.state,
    extraEnv: { RMD_CLAUDE_DIR: dirs.claude, RMD_CODEX_DIR: dirs.codex, RMD_CONTAINER_CONFIG_DIR: dirs.config,
      RMD_RECYCLE_HOST_LOCK: join(root, "host-recycle.lock"), RMD_RECYCLE_LOCK_WAIT_S: "2", ...opts.extraEnv },
  });
}

/** The `-e NAME=VALUE` values the `docker run` was given for NAME, in order. */
function runEnvValues(run: Run, name: string): string[] {
  const argv = run.calls.filter(c => isRun(c) && c.argv.includes("-d")).at(-1)?.argv ?? [];
  return argv.flatMap((a, i) => (argv[i - 1] === "-e" && a.startsWith(`${name}=`) ? [a.slice(name.length + 1)] : []));
}

test("W1-T4198: an instances app fields reach the container environment", () => {
  const run = runInstance(["gh_app_id: 4648213", "gh_app_installation_id: 155256285", "gh_app_private_key_path: /home/node/.claude/rmd-app.pem"]);
  assert.equal(run.status, 0, run.stderr);
  // The live container carries different fixture values; the registry is the declared identity and wins.
  assert.deepEqual(runEnvValues(run, "GH_APP_ID"), ["4648213"]);
  assert.deepEqual(runEnvValues(run, "GH_APP_INSTALLATION_ID"), ["155256285"]);
  assert.deepEqual(runEnvValues(run, "GH_APP_PRIVATE_KEY_PATH"), ["/home/node/.claude/rmd-app.pem"]);
  // An instance that declares none leaves the captured values exactly as they were.
  const bare = runInstance([]);
  assert.equal(bare.status, 0, bare.stderr);
  assert.deepEqual(runEnvValues(bare, "GH_APP_ID"), [DECLARED_RUNTIME_FIXTURE.GH_APP_ID]);
  assert.deepEqual(runEnvValues(bare, "GH_APP_INSTALLATION_ID"), [DECLARED_RUNTIME_FIXTURE.GH_APP_INSTALLATION_ID]);
  assert.deepEqual(runEnvValues(bare, "GH_APP_PRIVATE_KEY_PATH"), [DECLARED_RUNTIME_FIXTURE.GH_APP_PRIVATE_KEY_PATH]);
});

test("W1-T4198: an instances heap size reaches NODE_OPTIONS", () => {
  const run = runInstance(["max_old_space_mb: 4096"]);
  assert.equal(run.status, 0, run.stderr);
  // The ruled memory flags (operator ruling 2026-10-19) follow the heap flag; see the test below.
  assert.deepEqual(runEnvValues(run, "NODE_OPTIONS"), ["--max-old-space-size=4096 --max-semi-space-size=16"], "the registry size replaces the captured one");
  // Other flags the container carries survive; only the heap flag is replaced.
  const merged = runInstance(["max_old_space_mb: 2048"], "node-options-other-flag");
  assert.equal(merged.status, 0, merged.stderr);
  assert.deepEqual(runEnvValues(merged, "NODE_OPTIONS"), ["--enable-source-maps --max-old-space-size=2048 --max-semi-space-size=16"]);
  // Absent: the captured NODE_OPTIONS is carried with only the ruled memory flags added.
  const bare = runInstance([]);
  assert.deepEqual(runEnvValues(bare, "NODE_OPTIONS"), [`${DECLARED_RUNTIME_FIXTURE.NODE_OPTIONS} --max-semi-space-size=16`]);
  // Present but not a size: refused before anything is touched, never silently dropped.
  const bad = runInstance(["max_old_space_mb: lots"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /REFUSING -- instance 'fixture' has a malformed max_old_space_mb 'lots'/);
  assert.equal(bad.calls.filter(isRm).length, 0, "a refusal must leave the container alone");
});

// ── Operator ruling 2026-10-19: a recycle starts its daemon under the ruled memory flags ─────────
// A recycle CARRIES the outgoing container's NODE_OPTIONS, so before this the flags the launcher renders
// would have reached only a container the launcher itself created, and been lost at the next recycle.

test("operator ruling 2026-10-19: a recycled daemon runs the semi-space flag and the glibc malloc tuning", () => {
  const run = runRecycle("good");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(runEnvValues(run, "NODE_OPTIONS"), ["--max-old-space-size=8192 --max-semi-space-size=16"], "the heap ceiling is kept and the ruled flag added");
  assert.deepEqual(runEnvValues(run, "GLIBC_TUNABLES"), ["glibc.malloc.arena_max=2:glibc.malloc.trim_threshold=131072"]);
  // The smoke is spelled `docker container run`; it must run what the daemon will run.
  const smoke = run.calls.filter((c) => c.bin === "docker" && c.argv[0] === "container" && c.argv[1] === "run");
  const runs = [...smoke, ...run.calls.filter(isRun)];
  assert.ok(smoke.length >= 1 && runs.length >= 2, "control: a smoke run, then the daemon's");
  for (const r of runs) {
    assert.ok(r.argv.includes("NODE_OPTIONS=--max-old-space-size=8192 --max-semi-space-size=16"), `every launch carries the flag: ${r.argv.join(" ")}`);
    assert.ok(r.argv.includes("GLIBC_TUNABLES=glibc.malloc.arena_max=2:glibc.malloc.trim_threshold=131072"), `every launch carries the tuning: ${r.argv.join(" ")}`);
  }
});

test("operator ruling 2026-10-19: a container already on the flags recycles with ONE semi-space flag, its other words kept", () => {
  const run = runRecycle("memory-flags-carried");
  assert.doesNotMatch(run.stderr, /carries a runtime variable this recycle does not declare/, "GLIBC_TUNABLES is the policy's own name, not drift");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(runEnvValues(run, "NODE_OPTIONS"), ["--max-old-space-size=8192 --enable-source-maps --max-semi-space-size=16"]);
  assert.deepEqual(runEnvValues(run, "GLIBC_TUNABLES"), ["glibc.malloc.arena_max=2:glibc.malloc.trim_threshold=131072"], "set once, by the policy");
});

/** W1-T9071: a codex home with one settled session, a data-disk destination, a `stat` reporting the two on
 *  different filesystems, and a state dir with the named recycle actions pending. */
function codexSessionsRecycle(actions: string[]): { state: string; extraEnv: Record<string, string>; dst: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-codex-sessions-`));
  const state = mkdtempSync(join(tmpdir(), "recycle-state-"));
  const codex = join(root, "codex");
  mkdirSync(join(codex, "sessions"), { recursive: true });
  writeFileSync(join(codex, "sessions", "rollout.jsonl"), "x\n");
  const dst = join(root, "data-disk", "codex-sessions");
  const stat = join(root, "fake-stat");
  writeFileSync(stat, `#!/usr/bin/env bash\ncase "$3" in ${root}/data-disk*) echo 2 ;; *) echo 1 ;; esac\n`);
  chmodSync(stat, 0o755);
  mkdirSync(join(state, "recycle-actions", "pending"), { recursive: true });
  for (const a of actions) writeFileSync(join(state, "recycle-actions", "pending", a), "");
  return { state, dst, extraEnv: { RMD_CODEX_DIR: codex, RMD_CODEX_SESSIONS_DIR: dst, RMD_CODEX_SESSIONS_STAT: stat,
    STUB_EXTRA_MOUNTS: `${dst}\t/home/node/.codex/sessions\ttrue` } };
}

test("W1-T9071: a pending recycle action runs between docker rm and docker run, and its sessions bind reaches the new container", () => {
  const { state, dst, extraEnv } = codexSessionsRecycle(["codex-sessions-to-data-disk"]);
  const run = runRecycle("good", { stateDir: state, extraEnv });
  assert.equal(run.status, 0, run.stderr);
  const isActionPs = (c: Call) => c.bin === "docker" && c.argv.join(" ") === "ps --format {{.Names}}";
  const rmAt = run.calls.findIndex(isRm);
  const actionAt = run.calls.findLastIndex(isActionPs);
  const runAt = run.calls.findIndex(isRun);
  assert.ok(rmAt >= 0 && rmAt < actionAt && actionAt < runAt, `the action runs after docker rm and before docker run (rm ${rmAt}, action ${actionAt}, run ${runAt})`);
  assert.ok(run.calls[runAt]!.argv.join(" ").includes(`-v ${dst}:/home/node/.codex/sessions`), "this very launch binds the moved sessions");
  assert.equal(readFileSync(join(dst, "rollout.jsonl"), "utf8"), "x\n");
  assert.equal(readFileSync(join(state, "codex-sessions.ready"), "utf8"), `${dst}\n`);
  assert.deepEqual(readdirSync(join(state, "recycle-actions", "pending")), []);
  assert.match(run.stdout, /recycle-actions: stopped: codex-sessions-to-data-disk DONE/);
  assert.match(run.stdout, /recycle-container: codex sessions from /);
});

test("a reviewed recycle action that exits nonzero never stops the recycle: the replacement still starts after docker rm", () => {
  // The recycle runs under `set -euo pipefail`. Here the real action refuses with exit 5, because its stat says the data
  // disk shares the source's filesystem. It must be recorded FAILED, and the replacement must still start.
  const { state, dst, extraEnv } = codexSessionsRecycle(["codex-sessions-to-data-disk"]);
  const sameFilesystem = join(dirname(dirname(dst)), "same-filesystem-stat");
  writeFileSync(sameFilesystem, "#!/usr/bin/env bash\necho 1\n");
  chmodSync(sameFilesystem, 0o755);
  const run = runRecycle("good", { stateDir: state, extraEnv: { ...extraEnv, RMD_CODEX_SESSIONS_STAT: sameFilesystem } });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.equal(run.calls.filter(isRun).length, 1, "the replacement still starts");
  assert.ok(run.calls.findIndex(isRm) < run.calls.findIndex(isRun), "it starts after the old container was removed");
  assert.ok(!run.calls.find(isRun)!.argv.join(" ").includes(dst), "no bind without this instance's ready copy");
  assert.deepEqual(readdirSync(join(state, "recycle-actions", "pending")), []);
  assert.equal(readdirSync(join(state, "recycle-actions", "failed")).length, 1);
  assert.match(run.stderr, /recycle-actions: stopped: codex-sessions-to-data-disk FAILED \(exited 5\) — the recycle continues without it/);
});

test("W1-T9071: a failing recycle action never stops the recycle, and no sessions bind is planned without a ready copy", () => {
  const { state, dst, extraEnv } = codexSessionsRecycle(["not-a-reviewed-action"]);
  const run = runRecycle("good", { stateDir: state, extraEnv });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.calls.filter(isRun).length, 1, "the replacement still starts");
  assert.ok(!run.calls.find(isRun)!.argv.join(" ").includes(dst), "no bind without this instance's ready copy");
  assert.equal(readdirSync(join(state, "recycle-actions", "failed")).length, 1);
  assert.match(run.stderr, /not-a-reviewed-action FAILED \(no reviewed script/);
});

function modeRecycle(t: TestContext, fields: string[], opts: RunOpts = {}): Run {
  // Reuse a caller-owned root. Allocate and retire a fixture only when this invocation owns it.
  const root = opts.instanceRoot ?? mkdtempSync(join(tmpdir(), "rmd-mode-recycle-"));
  if (opts.instanceRoot === undefined) t.after(() => rmSync(root, { recursive: true, force: true }));
  return runInstance(fields, "good", { shellPath: "/bin/bash", ...opts, instanceRoot: root });
}

function stableModeCalls(run: Run): Call[] {
  return run.calls.map(c => ({ bin: c.bin, argv: c.argv.map(a => a.replaceAll(run.fixtureRecordingDir, "<recording>").replaceAll(run.fixtureStubDir, "<stub>")) }));
}

test("recycler fixture reuses its caller-owned root without allocating a second cleanup root", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-mode-recycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let registrations = 0;
  const context = { after: (...args: Parameters<TestContext["after"]>) => {
    registrations++;
    return t.after(...args);
  } } as TestContext;
  const run = modeRecycle(context, ["mode: shadow"], { instanceRoot: root });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(registrations, 0, "a caller-owned root must not allocate another root to retire");
  assert.ok(existsSync(join(root, "state", "state", "ledger.ndjson")));
});

test("recycler accepts existing shadow and live mode without activating it", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-mode-recycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opts = { instanceRoot: root, shellPath: "/bin/bash" };
  const legacy = runInstance([], "good", opts);
  assert.equal(legacy.status, 0, legacy.stderr);
  for (const mode of ["shadow", "live", '"shadow"', '"live"', "shadow   # comment", "live   "]) {
    const run = modeRecycle(t, [`mode: ${mode}`], opts);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(stableModeCalls(run), stableModeCalls(legacy), `mode ${mode} changes no lifecycle effect`);
    assert.deepEqual(runEnvValues(run, "RMD_INSTANCE_NAME"), ["fixture"]);
    for (const name of ["RMD_INSTANCE_MODE", "RMD_SHADOW_MODE", "RMD_CONTRIBUTOR_ADMISSION"]) assert.deepEqual(runEnvValues(run, name), []);
    assert.equal(run.calls.filter(isRun).length, 1);
    assert.match(run.stdout, /sha256:PULLEDID/);
  }
});

test("recycler refuses invalid or duplicate mode before effects", t => {
  const control = modeRecycle(t, ["mode: shadow"]);
  assert.equal(control.status, 0, control.stderr);
  for (const fields of [["mode: LIVE"], ["mode:"], ["mode: unknown"], ['mode: "shadow'], ['mode: live"'],
    ['mode: "live"suffix"'], ["mode: 'shadow'"], ["mode: shadow extra"], ["mode: shadow", "mode: live"],
    ["mode: shadow", "mode: shadow"], ["mode:", "mode: live"]]) {
    const root = mkdtempSync(join(tmpdir(), "rmd-mode-recycle-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const run = modeRecycle(t, fields, { instanceRoot: root });
    assert.equal(run.status, 2, `${fields.join(" / ")}: ${run.stderr}`);
    assert.match(run.stderr, /mode/);
    assert.deepEqual(run.calls, [], "not even the first Docker/Azure read or mutation is allowed");
    const fixtureState = join(root, "state", "state");
    assert.deepEqual(readdirSync(fixtureState), ["ledger.ndjson"], "only ledger evidence, no PAUSE or lifecycle state before refusal");
    const rows = readFileSync(join(fixtureState, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(rows.map((row) => row.step), ["recycle.invoked", "recycle.ended"]);
    assert.equal(rows[0].instance, "fixture");
    assert.equal(typeof rows[0].pid, "number");
    assert.equal(rows[1].run_id, rows[0].run_id);
    assert.equal(rows[1].outcome, "refused");
    assert.equal(rows[1].rc, 2);
  }
});

test("recycler mode compatibility preserves legacy effects and owner holds", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-mode-recycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state", "state");
  mkdirSync(state, { recursive: true });
  const pause = JSON.stringify({ reason: "owner hold", requestedAt: new Date().toISOString(), pid: 4242, host: "owner" });
  writeFileSync(join(state, "PAUSE"), pause);
  writeFileSync(join(state, "STOP"), "owner STOP remains authoritative\n");
  const legacy = modeRecycle(t, [], { instanceRoot: root });
  assert.equal(legacy.status, 0, legacy.stderr);
  for (const fields of [["mode: shadow"], ["mode: live"], []]) {
    const run = modeRecycle(t, fields, { instanceRoot: root });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(stableModeCalls(run), stableModeCalls(legacy));
    assert.equal(readFileSync(join(state, "PAUSE"), "utf8"), pause);
    assert.equal(readFileSync(join(state, "STOP"), "utf8"), "owner STOP remains authoritative\n");
    assert.doesNotMatch(run.stdout, /PAUSE engaged —/);
  }
  const unknown = modeRecycle(t, ["mode: shadow", "future_mode_policy: enabled"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown field 'future_mode_policy'/);
  assert.deepEqual(unknown.calls, []);
});

test("lifecycle mode grammar falsifiers exercise the real script arms: recycler", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-mode-recycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deploy = join(root, "deploy");
  cpSync(join(REPO_ROOT, "deploy"), deploy, { recursive: true });
  const script = join(deploy, "recycle-container.sh"), source = readFileSync(SCRIPT, "utf8");
  assert.equal(modeRecycle(t, ["mode: shadow"], { scriptPath: script }).status, 0, "the unmodified copied default must run first");
  const withoutRecognition = source.replace(/      mode\)\n[\s\S]*?        ;;\n/, "");
  assert.notEqual(withoutRecognition, source);
  writeFileSync(script, withoutRecognition);
  const refused = modeRecycle(t, ["mode: shadow"], { scriptPath: script });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /unknown field 'mode'/);
  assert.deepEqual(refused.calls, []);
  for (const [pattern, fields] of [
    [/^        \[ "\$value" = shadow \].*$/m, ["mode: invalid"]],
    [/^        \[ "\$instance_mode_seen" = 0 \].*$/m, ["mode: shadow", "mode: live"]],
  ] as const) {
    const mutated = source.replace(pattern, "        :");assert.notEqual(mutated, source);
    writeFileSync(script, mutated);
    const accepted = modeRecycle(t, [...fields], { scriptPath: script });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.calls.filter(isRun).length, 1, "deleting validation reaches the real recorded replacement effect");
  }
  writeFileSync(script, source);
  assert.equal(modeRecycle(t, ["mode: live"], { scriptPath: script }).status, 0);
});

test("selected diagnostic stream healthy completion remains private and closes its owned files", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selected-diagnostic-control-`));
  const scratch = join(root, "tmp"), bin = join(root, "bin"), effects = join(root, "forbidden-effects");
  mkdirSync(scratch); mkdirSync(bin);
  for (const name of ["docker", "az", "systemctl", "sudo", "git", "ssh", "curl"]) {
    writeFileSync(join(bin, name), '#!/bin/sh\nprintf "FORBIDDEN_EXTERNAL_EFFECT\\n" >> "$DIAGNOSTIC_FORBIDDEN_LOG"\nexit 97\n', { mode: 0o700 });
  }
  let closed = false;
  try {
    const result = spawnSync("bash", ["-c", [
      'source "$1"',
      "SELECTED_REGISTRY_ACTIVE=1; SELECTED_REGISTRY_CALLER=fixture",
      "selected_registry_diagnostics",
      "( selected_registry_cleanup_diagnostics 0 )",
      '[ -d "${SELECTED_REGISTRY_DIAGNOSTIC_DIR}" ] || exit 98',
      "printf 'synthetic-private-diagnostic-canary\\n'",
      "selected_registry_finish_diagnostics 0",
    ].join("\n"), "fixture", SCRIPT], {
      cwd: REPO_ROOT, encoding: "utf8", timeout: 10000,
      env: { ...process.env, HOME: root, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}`, DIAGNOSTIC_FORBIDDEN_LOG: effects },
    });
    closed = result.status !== null && result.signal === null && result.error === undefined;
    assert.equal(closed, true, "a fixture that did not close retains its private directory");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout + result.stderr, /private details withheld/);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-private-diagnostic-canary/);
    assert.equal(existsSync(effects), false, "loading and completing diagnostics invokes no external effect");
    assert.deepEqual(readdirSync(scratch), [], "real completion removes the owned FIFO and directory");
  } finally { if (closed) rmSync(root, { recursive: true, force: true }); }
});

for (const [title, failSetup] of [
  ["selected diagnostic EXIT cleanup removes a directory allocated by a failing mktemp command", 'mktemp() { command mktemp "$@"; return 91; }'],
  ["selected diagnostic EXIT cleanup removes its directory after FIFO creation fails", 'mkfifo() { return 91; }'],
  ["selected diagnostic EXIT cleanup closes descriptors when completion identity is unavailable", 'node() { return 91; }'],
] as const) test(title, () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selected-diagnostic-failed-allocation-`));
  const scratch = join(root, "tmp"), bin = join(root, "bin"), effects = join(root, "forbidden-effects");
  mkdirSync(scratch); mkdirSync(bin);
  for (const name of ["docker", "az", "systemctl", "sudo", "git", "ssh", "curl"]) {
    writeFileSync(join(bin, name), '#!/bin/sh\nprintf "FORBIDDEN_EXTERNAL_EFFECT\\n" >> "$DIAGNOSTIC_FORBIDDEN_LOG"\nexit 97\n', { mode: 0o700 });
  }
  let closed = false;
  try {
    const result = spawnSync("bash", ["-c", [
      'source "$1"',
      "SELECTED_REGISTRY_ACTIVE=1; SELECTED_REGISTRY_CALLER=fixture",
      // Exercise the real setup arm; refused setup starts no lifecycle operation.
      failSetup,
      "if selected_registry_diagnostics; then exit 99; else exit 2; fi",
    ].join("\n"), "fixture", SCRIPT], {
      cwd: REPO_ROOT, encoding: "utf8", timeout: 10000,
      env: { ...process.env, HOME: root, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}`, DIAGNOSTIC_FORBIDDEN_LOG: effects },
    });
    closed = result.status !== null && result.signal === null && result.error === undefined;
    assert.equal(closed, true, "a fixture that did not close retains its private directory");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /diagnostics unavailable; no operation started/);
    assert.equal(existsSync(effects), false, "an allocation refusal starts no external operation");
    assert.deepEqual(readdirSync(scratch), [], "EXIT cleanup owns an allocation even before a filter PID exists");
  } finally { if (closed) rmSync(root, { recursive: true, force: true }); }
});
