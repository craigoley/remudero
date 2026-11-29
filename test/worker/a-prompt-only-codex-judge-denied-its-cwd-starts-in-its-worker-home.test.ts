// W1-T15315 — A PROMPT-ONLY CODEX JUDGE WHOSE CWD CODEX MAY NOT READ STARTS IN ITS OWN WORKER HOME.
//
// The image's managed Codex requirements (deploy/codex-requirements.toml, installed root-owned at
// /etc/codex/requirements.toml) deny reads under /home/node/Remudero/state. Since slot deploys the daemon runs
// from state/daemon-slots/<slot>, and every judge's cwd is that checkout, so each prompt-only Codex judge was
// denied its own cwd and aborted at thread start: "failed to load AGENTS.md instructions … Permission denied
// (os error 13)" (risk-judge, 2026-11-29 08:09Z, codex-cli 0.171.0). Such a run now starts in an empty folder in
// its own worker home; every other run keeps its cwd.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_PROMPT_ONLY_CWD, codexManagedDenyReadPaths, codexPromptOnlyCwd } from "#src/lib/codex-prompt-only-cwd.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-prompt-only-cwd-"));
  const state = join(root, "state"), slot = join(state, "daemon-slots", "a"), home = join(root, "worker-home");
  mkdirSync(slot, { recursive: true });
  mkdirSync(home, { recursive: true });
  const requirements = join(root, "requirements.toml");
  writeFileSync(requirements, `# managed\n[permissions.filesystem]\ndeny_read = [\n  "/home/node/.codex/auth.json",\n  "${state}",\n]\n`);
  return { root, state, slot, home, requirements };
}

test("W1-T15315 criterion 1: a prompt-only read-only run whose cwd is under a managed deny_read path starts in an empty folder in its worker home", () => {
  const f = fixture();
  try {
    const denies = codexManagedDenyReadPaths(f.requirements);
    assert.ok(denies.includes(f.state), `the managed deny list is read from the requirements file: ${JSON.stringify(denies)}`);
    const moved = codexPromptOnlyCwd({ cwd: f.slot, workerHome: f.home, tools: [] }, denies);
    assert.equal(moved.cwd, join(f.home, CODEX_PROMPT_ONLY_CWD), "the judge runs from its own worker home");
    assert.ok(existsSync(moved.cwd), "the replacement folder exists before Codex starts");
    assert.deepEqual(readdirSync(moved.cwd), [], "and it is empty: no doc or config reaches the judge from elsewhere");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15315 criterion 2: the image's own requirements file names the state root, so the daemon slot is covered", () => {
  const denies = codexManagedDenyReadPaths(join(process.cwd(), "deploy", "codex-requirements.toml"));
  assert.ok(denies.includes("/home/node/Remudero/state"), `deploy/codex-requirements.toml denies the state root: ${JSON.stringify(denies)}`);
  const moved = codexPromptOnlyCwd({ cwd: "/home/node/Remudero/state/daemon-slots/a", workerHome: mkdtempSync(join(tmpdir(), "rmd-codex-wh-")), tools: [] }, denies);
  try {
    assert.notEqual(moved.cwd, "/home/node/Remudero/state/daemon-slots/a", "a judge at the daemon slot is relocated");
  } finally {
    rmSync(join(moved.cwd, ".."), { recursive: true, force: true });
  }
});

test("W1-T15315 criterion 3: a run with tools, a disposable review, or a cwd no managed rule covers keeps its cwd exactly", () => {
  const f = fixture();
  try {
    const denies = codexManagedDenyReadPaths(f.requirements);
    const free = join(f.root, "worktrees", "run-1");
    mkdirSync(free, { recursive: true });
    for (const args of [
      { cwd: f.slot, workerHome: f.home, tools: ["Read"] },
      { cwd: f.slot, workerHome: f.home, tools: ["Bash", "Edit"] },
      { cwd: f.slot, workerHome: f.home, tools: [], sandboxIntent: "disposable-review" },
      { cwd: f.slot, workerHome: f.home },
      { cwd: free, workerHome: f.home, tools: [] },
    ]) {
      assert.equal(codexPromptOnlyCwd(args, denies), args, `unchanged: ${JSON.stringify(args)}`);
    }
    assert.equal(existsSync(join(f.home, CODEX_PROMPT_ONLY_CWD)), false, "no replacement folder is made for a kept cwd");
    assert.deepEqual(codexManagedDenyReadPaths(join(f.root, "absent.toml")), [], "no requirements file: nothing is denied, so nothing moves");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
