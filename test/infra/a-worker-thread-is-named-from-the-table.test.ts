import assert from "node:assert/strict";
import { test } from "node:test";
import { OS_THREAD_NAME_MAX, THREAD_NAMES, threadName } from "#src/lib/thread-names.js";

test("W1-T17724 every thread site returns its own short name", () => {
  const sites = Object.keys(THREAD_NAMES) as (keyof typeof THREAD_NAMES)[];
  assert.ok(sites.length >= 20, `positive control: the table holds the spawn sites (${sites.length})`);
  const seen = new Set<string>();
  for (const site of sites) {
    assert.equal(threadName(site), THREAD_NAMES[site], site);
    const name = threadName(site);
    assert.ok(Buffer.byteLength(name) <= OS_THREAD_NAME_MAX, `${name} is cut by the OS`);
    assert.ok(!seen.has(name), `${name} is shared by two sites`);
    seen.add(name);
  }
});
