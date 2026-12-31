import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { RmdError } from "#src/lib/errors.js";
import { ghBrokerDir } from "#src/lib/gh-read-broker-client.js";
import { ghBrokerCommand, GhReadBroker, serveGhReadBroker } from "#src/lib/gh-read-broker.js";
import { ProductBuildService } from "#src/lib/product-build.js";
import { ProductCaseService } from "#src/lib/product-case.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import { daemonGitCredentialSocketPath, startDaemonGitCredentialSocket } from "#src/lib/secret-boundary.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19705 criterion 1: the reproduction lists each startup component that creates a directory with its mode", async (t) => {
  const root = ownedFixtureDir(t, "startup").dir;
  const inventory: Array<{ component: string; directory: string; requestedMode: unknown; mode: number }> = [];
  const mkdir = fs.mkdirSync;
  let component = "product constructors";
  t.mock.method(fs, "mkdirSync", (path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    const result = mkdir(path, options);
    inventory.push({ component, directory: String(path), requestedMode: options?.mode, mode: statSync(path).mode & 0o777 });
    return result;
  });
  syncBuiltinESMExports();
  try {
    const productRoot = join(root, "products");
    for (const [name, construct] of [
      ["ProductIntentStore", () => new ProductIntentStore({ root: productRoot })],
      ["ProductCaseService", () => new ProductCaseService({ root: productRoot })],
      ["ProductBuildService", () => new ProductBuildService({ root: productRoot })],
    ] as const) {
      component = name;
      construct();
      assert.deepEqual(inventory, [], `${name} creates no directory at construction`);
      assert.equal(existsSync(productRoot), false);
      t.diagnostic(`${name}: no constructor directory creation`);
    }

    const cacheHome = join(root, "cache-home");
    const dir = ghBrokerDir({ RMD_GH_CACHE_HOME: cacheHome })!;
    component = "GhReadBroker.constructor";
    const broker = new GhReadBroker(dir);
    const expected = [cacheHome, join(cacheHome, "remudero"), dir, join(dir, "cache")].map((directory) => ({
      component, directory, requestedMode: 0o700, mode: 0o700,
    }));
    assert.deepEqual(inventory, expected);

    component = "serveGhReadBroker";
    // The real ownership check stops boot before any credential lookup or socket bind.
    await assert.rejects(serveGhReadBroker({ dir, broker, uid: statSync(dir).uid + 1 }), /belongs to uid/);
    expected.push({ component, directory: dir, requestedMode: 0o700, mode: 0o700 });
    assert.deepEqual(inventory, expected);

    component = "secret-boundary.startDaemonGitCredentialSocket";
    const stateDir = join(root, "state");
    const socketPath = daemonGitCredentialSocketPath(stateDir);
    const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
    const listener = t.mock.fn(async () => { throw new Error("reproduction stops before socket bind"); });
    const handle = await startDaemonGitCredentialSocket({
      ready: Promise.resolve(), stateDir,
      log: (step, fields) => rows.push({ step, fields }),
      mint: async () => { throw new Error("no credential should be requested during directory preparation"); },
      socketStarter: listener,
    });
    assert.equal(handle, undefined);
    assert.equal(listener.mock.callCount(), 1);
    assert.ok(rows.some((row) => String(row.fields.reason).includes("reproduction stops before socket bind")));
    expected.push({ component, directory: dirname(socketPath), requestedMode: 0o700, mode: 0o700 });
    assert.deepEqual(inventory, expected);
    for (const entry of inventory) t.diagnostic(`${entry.component}: ${entry.directory} mode 0${entry.mode.toString(8)}`);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("W1-T19705 criterion 2: an unwritable state root makes the failing component throw a message that names that component and directory", async (t) => {
  const root = ownedFixtureDir(t, "startup-refusal").dir;
  const stateRoot = join(root, "state");
  // A file at the configured state root prevents directory preparation for every uid.
  writeFileSync(stateRoot, "not a directory\n");
  const cacheHome = join(stateRoot, "cache-home");
  const dir = ghBrokerDir({ RMD_GH_CACHE_HOME: cacheHome })!;
  const server = t.mock.fn(serveGhReadBroker);
  const start = async (directory: string) => await server({ dir: directory, broker: new GhReadBroker(directory) });
  assert.equal(statSync(stateRoot).isFile(), true);
  await assert.rejects(start(dir), (error: unknown) => {
    assert.ok(error instanceof RmdError);
    assert.equal(error.message, `gh-broker: cannot prepare cache component ${stateRoot}: not a directory`,
      `gh-broker could not prepare ${stateRoot} before its server checks`);
    assert.equal(error.details?.component, stateRoot);
    assert.equal(error.exitCode, 2);
    return true;
  });
  assert.equal(server.mock.callCount(), 0, "constructor refusal precedes the server's ownership, path and identity checks");
  let output = "";
  const code = await ghBrokerCommand(["serve"], start, { RMD_GH_CACHE_HOME: cacheHome }, (text) => { output += text; });
  assert.equal(code, 2);
  assert.equal(output, `gh-broker: cannot prepare cache component ${stateRoot}: not a directory\n`);
  assert.equal(server.mock.callCount(), 0);
  assert.equal(existsSync(join(dir, "cache")), false);

  unlinkSync(stateRoot);
  mkdirSync(stateRoot, { mode: 0o700 });
  const healthy = new GhReadBroker(dir);
  assert.equal(statSync(join(dir, "cache")).mode & 0o777, 0o700);
  await assert.rejects(server({ dir, broker: healthy, uid: statSync(dir).uid + 1 }), /belongs to uid/);
  assert.equal(server.mock.callCount(), 1, "a writable state root reaches the real server checks");
});
