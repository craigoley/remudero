import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/**
 * W1-T16420. deploy/recycle-container.sh mounts the instance's claude_dir unconditionally, so a recycle of an
 * instance whose claude_dir was never created let Docker create it as root. The recycle now refuses (exit 2) in its
 * instance validation block, ahead of every docker call, pause write and drain.
 */

function recycle(claudeDirExists: boolean) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}claude-dir-`));
  try {
    const scriptRoot = join(root, "checkout");
    cpSync(join(REPO_ROOT, "deploy"), join(scriptRoot, "deploy"), { recursive: true });
    mkdirSync(join(scriptRoot, ".remudero"), { recursive: true });
    const state = join(root, "state"), codex = join(root, "codex"), config = join(root, "config"), claude = join(root, "claude");
    for (const dir of [state, codex, config, ...(claudeDirExists ? [claude] : [])]) mkdirSync(dir);
    writeFileSync(join(scriptRoot, ".remudero", "daemon-instances.yaml"), ["instances:", "  fixture:", "    repo: remudero",
      "    github_repo: owner/remudero", `    state_dir: ${state}`, "    container_name: remudero-fixture",
      "    image: test-registry.azurecr.io/remudero:latest", `    claude_dir: ${claude}`, `    codex_dir: ${codex}`,
      `    container_config_dir: ${config}`, ""].join("\n"));
    const bin = join(root, "bin"), calls = join(root, "calls");
    mkdirSync(bin);
    for (const name of ["docker", "az"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\t%s\\n' ${name} "$*" >> "${calls}"\nexit 97\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const result = spawnSync("bash", [join(scriptRoot, "deploy", "recycle-container.sh"), "--instance", "fixture"], {
      encoding: "utf8", cwd: scriptRoot, timeout: 60_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: root, RMD_STATE_DIR: "", RMD_CLAUDE_DIR: "",
        RMD_INSTANCE_REGISTRY: undefined, RMD_SELECTED_INSTANCE_REGISTRY: undefined, RMD_INSTANCE_REGISTRY_DIGEST: undefined,
        RMD_INSTANCE_REGISTRY_LAUNCH_BINDING: undefined, GH_TOKEN: "", RMD_RECYCLE_FIRST_BOOT: "1",
        RMD_RECYCLE_DOCKERENV_PATH: join(root, "no-such-dockerenv") },
    });
    return { result, claude, state, dockerCalls: existsSync(calls) ? readFileSync(calls, "utf8") : "",
      paused: existsSync(join(state, "state", "PAUSE")), claudeCreated: existsSync(claude) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T16420 criterion 1: a recycle of an instance with an absent claude_dir refuses before it stops anything", () => {
  const run = recycle(false);
  assert.equal(run.result.status, 2, run.result.stdout + run.result.stderr);
  assert.ok(run.result.stderr.includes(run.claude), `the refusal names the path: ${run.result.stderr}`);
  assert.match(run.result.stderr, /install-host-units\.sh --install --instance fixture/);
  assert.equal(run.dockerCalls, "", "no docker or az call precedes the refusal");
  assert.equal(run.paused, false, "no pause was written");
  assert.equal(run.claudeCreated, false, "the refusal never creates the directory");
});

test("W1-T16420 criterion 1 control: a present claude_dir passes the claude_dir refusal", () => {
  const run = recycle(true);
  assert.doesNotMatch(run.result.stdout + run.result.stderr, /is not an existing directory/);
});
