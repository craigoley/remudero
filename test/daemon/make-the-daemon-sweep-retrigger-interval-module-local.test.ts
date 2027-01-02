import assert from "node:assert/strict";
import { test } from "node:test";

test("test/daemon/make-the-daemon-sweep-retrigger-interval-module-local.test.ts: the daemon keeps its sweep retrigger interval module-local", async () => {
  const daemon = await import("#src/lib/daemon.js");
  assert.equal(Object.hasOwn(daemon, "DEFAULT_SWEEP_RETRIGGER_INTERVAL_MS"), false);
});
