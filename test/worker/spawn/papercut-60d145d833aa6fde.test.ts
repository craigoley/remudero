import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_SHELL_WRAPPER_RE, codexCommandScript } from "#src/lib/worker-provider.js";

test("W1-T20749: reproduces and resolves the recurring bash problem (unclear-message)", () => {
  // A wrapper whose flags are split or interactive used to be reported as the whole wrapper line.
  assert.equal(CODEX_SHELL_WRAPPER_RE.test("/bin/bash -l -c 'git status --short'"), true);
  assert.equal(codexCommandScript("/bin/bash -l -c 'git status --short'"), "git status --short");
  assert.equal(codexCommandScript("/bin/zsh -ilc 'pwd'"), "pwd");
});

test("W1-T20749: existing successful use of bash is preserved", () => {
  assert.equal(codexCommandScript("/bin/bash -lc 'git status --short'"), "git status --short");
  assert.equal(codexCommandScript("bash -c 'pwd'"), "pwd");
  assert.equal(codexCommandScript("git status --short"), "git status --short");
  assert.equal(codexCommandScript("bash -lc \"echo $HOME\""), "bash -lc \"echo $HOME\"");
});
