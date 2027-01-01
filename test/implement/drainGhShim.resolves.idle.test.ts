import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { drainGhShim, fixtureWork } from "#test/setup/gh-shim-drain.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const run = promisify(execFile);

test("W1-T15685 criterion 1: drainGhShim waits for an open call to end", async () => {
  const gh = ghShim([{ when: "slow", delaySeconds: 0.4 }]);
  try {
    const work = fixtureWork();
    const call = work.wrap(() => run(`${gh.dir}/gh`, ["slow"]))();
    await drainGhShim(gh, work);
    assert.deepEqual(gh.events().map((event) => event.phase), ["start", "end"]);
    await call;
  } finally { rmSync(gh.dir, { recursive: true, force: true }); }
});

test("W1-T15685 criterion 1: drainGhShim waits for a call not yet started, never on elapsed samples alone", async () => {
  const gh = ghShim();
  try {
    let call: Promise<unknown> | undefined;
    // Well past several idle windows with no shim event at all.
    const work = fixtureWork();
    work.wrap(() => { setTimeout(() => { call = run(`${gh.dir}/gh`, ["late"]); }, 400).unref(); })();
    await drainGhShim(gh, work);
    assert.deepEqual(gh.calls(), ["late"]);
    assert.equal(gh.events().length, 2);
    await call;
  } finally { rmSync(gh.dir, { recursive: true, force: true }); }
});

test("W1-T15685 criterion 1: drainGhShim waits for a read that outlived the answer its caller got", async () => {
  const gh = ghShim();
  try {
    const work = fixtureWork();
    let read: Promise<unknown> | undefined;
    await work.wrap(async () => {
      read = sleep(300).then(() => run(`${gh.dir}/gh`, ["outlived"]));
    })();
    await drainGhShim(gh, work);
    assert.deepEqual(gh.calls(), ["outlived"]);
    await read;
  } finally { rmSync(gh.dir, { recursive: true, force: true }); }
});
