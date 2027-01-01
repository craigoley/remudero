import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { promisify } from "node:util";
import { drainGhShim } from "#test/setup/gh-shim-drain.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const run = promisify(execFile);

test("W1-T15685 criterion 1: drainGhShim waits for an open call to end", async () => {
  const gh = ghShim([{ when: "slow", delaySeconds: 0.4 }]);
  try {
    const call = run(`${gh.dir}/gh`, ["slow"]);
    await drainGhShim(gh);
    assert.deepEqual(gh.events().map((event) => event.phase), ["start", "end"]);
    await call;
  } finally { rmSync(gh.dir, { recursive: true, force: true }); }
});

test("W1-T15685 criterion 1: drainGhShim waits for a call not yet started, never on elapsed samples alone", async () => {
  const gh = ghShim();
  try {
    let call: Promise<unknown> | undefined;
    // Well past several idle windows with no shim event at all.
    setTimeout(() => { call = run(`${gh.dir}/gh`, ["late"]); }, 400);
    await drainGhShim(gh);
    assert.deepEqual(gh.calls(), ["late"]);
    assert.equal(gh.events().length, 2);
    await call;
  } finally { rmSync(gh.dir, { recursive: true, force: true }); }
});
