import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_SHELL_WRAPPER_RE, codexCommandScript } from "#src/lib/worker-provider.js";

test("W1-T19188: reproduces and resolves the recurring bash problem (refused-valid-use)", () => {
  const command = "/opt/homebrew/bin/bash -lc 'pwd && git status --short'";

  assert.equal(CODEX_SHELL_WRAPPER_RE.test(command), true);
  assert.equal(codexCommandScript(command), "pwd && git status --short");
});

test("W1-T19188: existing successful use of bash is preserved", () => {
  assert.equal(codexCommandScript("/bin/bash -lc 'git status --short'"), "git status --short");
  assert.equal(codexCommandScript("bash -c 'pwd'"), "pwd");
  assert.equal(codexCommandScript("git status --short"), "git status --short");
});
