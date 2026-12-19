/**
 * deploy/serve-container.sh carries RMD_SERVE_HOOK_PORT, the switch for W1-T14986's ack-first webhook
 * listener, into every serve launch: set, it is passed; unset on a --replace, the outgoing container's
 * value is kept; unset with no container, the launch is exactly as before.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { deadHostSwitchEnv } from "#test/setup/no-live-remote.js"; // W1-T14646: host switch seams at dead paths

/** A --dry-run serve launch against a fake docker. `existingPort` makes a running remudero-serve whose env holds that port. */
function dryRun(t: { after: (fn: () => void) => void }, opts: { args?: string[]; env?: Record<string, string>; existingPort?: string } = {}): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-hook-port-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const state = join(root, "rmd-state2");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, "code"), { recursive: true });
  mkdirSync(join(state, "state"), { recursive: true });
  const existing = opts.existingPort === undefined ? "" : `
if [ "\${1:-}" = inspect ]; then
  case "$*" in
    *.Config.Env*) printf 'PATH=/usr/bin\\nRMD_SERVE_HOOK_PORT=${opts.existingPort}\\n'; exit 0 ;;
    *--format*) exit 0 ;;
    *remudero-serve-next*) exit 1 ;;
    *) exit 0 ;;
  esac
fi`;
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
if [ "\${1:-}" = network ] && [ "\${2:-}" = inspect ]; then exit 0; fi${existing}
exit 1
`);
  chmodSync(join(bin, "docker"), 0o755);
  const r = spawnSync("bash", [join(REPO_ROOT, "deploy", "serve-container.sh"), "--dry-run", ...(opts.args ?? [])], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
    // A minimal env, never ...process.env: a reviewer's proof env carries the daemon's own names
    // (RMD_INSTANCE_REGISTRY*, serve waits), which turn on paths this dry run is not about.
    env: { ...deadHostSwitchEnv(),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: root,
      GH_TOKEN: "test-token",
      RMD_STATE_DIR: state,
      RMD_SERVE_REPO_DIR: join(root, "code"),
      RMD_SERVE_DOCKER_NETWORK: "rmd-test-net",
      RMD_SERVE_DOCKERENV_PATH: join(root, "no-dockerenv"),
      RMD_SERVE_BLUE_GREEN: "off",
      RMD_SCRATCH: "off",
      RMD_SERVE_HOOK_PORT: "",
      ...opts.env,
    },
  });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, out);
  return out;
}

/** The printed `docker run ...` line. */
function launchLine(out: string): string {
  const line = out.split("\n").find((l) => l.startsWith("  docker run "));
  assert.ok(line, `a dry run prints the launch:\n${out}`);
  return line!;
}

// Keep the full titles literal so the acceptance runner can locate this file before running Node.
test("W1-T15499: a serve launch passes RMD_SERVE_HOOK_PORT when it is set", (t) => {
  const out = dryRun(t, { env: { RMD_SERVE_HOOK_PORT: "4318" } });
  assert.match(launchLine(out), / -e RMD_SERVE_HOOK_PORT=4318 /);
  assert.match(out, /webhook listener on port 4318/);
});

test("W1-T15499: a replace keeps the outgoing container's hook port", (t) => {
  const kept = dryRun(t, { args: ["--replace"], existingPort: "4318" });
  assert.match(launchLine(kept), / -e RMD_SERVE_HOOK_PORT=4318 /, "unset in the shell, the old container's port carries over");
  assert.match(kept, /preserving the existing webhook listener port 4318/);
  const explicit = dryRun(t, { args: ["--replace"], existingPort: "4318", env: { RMD_SERVE_HOOK_PORT: "4320" } });
  assert.match(launchLine(explicit), / -e RMD_SERVE_HOOK_PORT=4320 /, "an explicit value for this launch wins");
  assert.doesNotMatch(launchLine(explicit), /RMD_SERVE_HOOK_PORT=4318/);
  const none = dryRun(t, { args: ["--replace"], existingPort: "" });
  assert.doesNotMatch(launchLine(none), /RMD_SERVE_HOOK_PORT/, "an outgoing container with no port keeps none");
});

test("W1-T15499: an unset hook port launches exactly as before", (t) => {
  const enabled = dryRun(t, { env: { RMD_SERVE_HOOK_PORT: "4318" } });
  assert.match(launchLine(enabled), / -e RMD_SERVE_HOOK_PORT=4318 /);

  const out = dryRun(t);
  assert.doesNotMatch(launchLine(out), /RMD_SERVE_HOOK_PORT/);
  assert.doesNotMatch(out, /webhook listener on port/);
});
