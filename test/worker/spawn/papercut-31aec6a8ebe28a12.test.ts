import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { codexCommandScript } from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T19190: existing successful use of bash is preserved", () => {
  const script = 'printf "ready\\n"; read -r value; printf "%s\\n" "$value"; pwd; printf "diagnostic\\n" >&2';
  const wrapped = `/bin/bash -lc '${script}'`;
  // The provider reports the shell wrapper; the adapter must retain the executable script.
  assert.equal(codexCommandScript(wrapped), script);
  assert.equal(codexCommandScript(`bash -c '${script}'`), script);
  assert.equal(codexCommandScript(script), script);

  const result = spawnSync("bash", ["-c", codexCommandScript(wrapped)], {
    cwd: REPO_ROOT, input: "from stdin\n", encoding: "utf8", timeout: 5_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `ready\nfrom stdin\n${REPO_ROOT}\n`);
  assert.equal(result.stderr, "diagnostic\n");
});
