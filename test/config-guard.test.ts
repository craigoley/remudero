import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { configPath } from "#src/lib/config.js";
import { test } from "node:test";
import { assertConfigPathNotLive, LiveWriteBlockedError } from "#src/lib/live-write-guard.js";

test("test/config-guard.test.ts — W1-T14116 criterion 1: test signals refuse the operator config without an override", () => {
  const home = mkdtempSync(join(tmpdir(), "rmd-config-guard-"));
  try {
    const homes = { operator: join(home, "operator"), alias: join(home, "alias") };
    const operatorHome = () => homes.operator;
    mkdirSync(operatorHome());
    const path = join(operatorHome(), ".config", "remudero", "config.json");
    symlinkSync(operatorHome(), homes.alias, "dir");
    for (const candidate of [path, join(homes.alias, ".config", "remudero", "config.json")]) {
      for (const [env, argv1] of [
        [{ NODE_TEST_CONTEXT: "child-v8" }, "rmd.js"],
        [{ NODE_TEST_CONTEXT: "child-v8", RMD_ALLOW_LIVE_WRITES: "1" }, "rmd.js"],
        ...["ts", "cts", "mts", "js", "cjs", "mjs", "tsx", "jsx"].map((ext) => [{ NODE_TEST_CONTEXT: "", RMD_ALLOW_LIVE_WRITES: "1" }, `suite.test.${ext}`]),
      ] as [NodeJS.ProcessEnv, string][]) {
        assert.throws(() => assertConfigPathNotLive(candidate, env, { operatorHome, argv1 }), (error: unknown) => {
          assert.ok(error instanceof LiveWriteBlockedError);
          assert.equal(error.boundary, "instance-config");
          return true;
        });
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("W1-T14116 criterion 3: a synchronous config writer is refused by the resolver", (t) => {
  const home = mkdtempSync(join(tmpdir(), "rmd-config-sync-"));
  const originalHome = process.env.HOME;
  try {
    t.mock.method(os, "userInfo", () => ({ uid: 1000, gid: 1000, username: "fixture", shell: "/bin/sh", homedir: home }));
    syncBuiltinESMExports();
    process.env.HOME = home;
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    assert.throws(() => writeFileSync(configPath(), "must not be written"), (error: unknown) => {
      assert.ok(error instanceof LiveWriteBlockedError);
      assert.equal(error.boundary, "instance-config");
      return true;
    });
    assert.equal(existsSync(join(home, ".config", "remudero", "config.json")), false);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  }
});
