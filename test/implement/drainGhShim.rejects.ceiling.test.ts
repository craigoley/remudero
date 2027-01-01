import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { promisify } from "node:util";
import { drainGhShim, fixtureWork } from "#test/setup/gh-shim-drain.js";
import { ghShim } from "#test/helpers/gh-shim.js";

test("W1-T15685 criterion 2: drainGhShim rejects at its ceiling and names the open call count", async () => {
  const gh = ghShim([{ when: "stuck", delaySeconds: 2 }]);
  try {
    const call = promisify(execFile)(`${gh.dir}/gh`, ["stuck"]);
    await assert.rejects(drainGhShim(gh, fixtureWork(), { ceilingMs: 500 }), /not idle after 500 ms; 1 gh call\(s\) still open/);
    await call;
  } finally { rmSync(gh.dir, { recursive: true, force: true }); }
});
