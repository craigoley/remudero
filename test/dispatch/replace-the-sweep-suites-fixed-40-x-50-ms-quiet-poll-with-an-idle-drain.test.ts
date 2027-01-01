import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { promisify } from "node:util";
import { drainGhShim, fixtureWork } from "#test/setup/gh-shim-drain.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const run = promisify(execFile);

test("a read queued behind a posted review is drained before the shim is torn down", async () => {
  const gh = ghShim();
  const path = process.env.PATH;
  process.env.PATH = `${gh.dir}:${path}`;
  let read: Promise<unknown> | undefined;
  const work = fixtureWork();
  try {
    // The review posts at once; the refill read behind it spawns later, on whatever PATH is then in force.
    await work.wrap(() => new Promise<void>((posted) => {
      setImmediate(() => {
        posted();
        setTimeout(() => { read = run("gh", ["queued-read"], { env: process.env }); }, 300).unref();
      });
    }))();
    assert.deepEqual(gh.calls(), [], "the read has not started when the review is posted");
    await drainGhShim(gh, work);
  } finally {
    process.env.PATH = path;
  }
  try {
    assert.deepEqual(gh.calls(), ["queued-read"]);
    assert.equal(gh.events().length, 2);
    await read;
  } finally { rmSync(gh.dir, { recursive: true, force: true }); }
});
