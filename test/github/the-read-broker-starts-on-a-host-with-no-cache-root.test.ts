import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { brokerRequest, ghBrokerDir } from "#src/lib/gh-read-broker-client.js";
import { ghBrokerCommand, GhReadBroker, serveGhReadBroker } from "#src/lib/gh-read-broker.js";
import { MAX_UNIX_SOCKET_PATH_BYTES, shortPathWhenTooLong } from "#src/lib/short-path-root.js";

function fixture(t: TestContext) {
  const prefix = "rmd-c-";
  const root = mkdtempSync(shortPathWhenTooLong(join(tmpdir(), prefix), (base) => join(base, prefix),
    (candidate) => Buffer.byteLength(join(`${candidate}XXXXXX`, "c", "nested", "remudero", "gh-broker", "broker.sock")) <= MAX_UNIX_SOCKET_PATH_BYTES,
    existsSync));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function broker(dir: string, root: string) {
  return new GhReadBroker(dir, async () => ({ stdout: "octo\n", stderr: "", exitCode: 0 }),
    undefined, undefined, undefined, { sharedPaceRoot: null, env: {}, stateDir: join(root, "state") });
}

async function start(env: NodeJS.ProcessEnv, root: string) {
  let output = "";
  const code = await ghBrokerCommand(["serve"], async (dir) => {
    const server = await serveGhReadBroker({ dir, broker: broker(dir, root) });
    await server.close();
    return server;
  }, env, (text) => { output += text; });
  return { code, output };
}

describe("test/github/the-read-broker-starts-on-a-host-with-no-cache-root.test.ts", () => {
  test("W1-T10368: a broker with no cache root creates each component 0700", async (t) => {
    for (const source of ["HOME", "XDG_CACHE_HOME", "RMD_GH_CACHE_HOME"]) {
      const root = fixture(t);
      chmodSync(root, 0o755);
      const env = source === "HOME" ? { HOME: root } : { [source]: join(root, "c", "nested") };
      const dir = ghBrokerDir(env)!;
      const mask = process.umask(0o777);
      let instance: GhReadBroker;
      try { instance = broker(dir, root); }
      finally { process.umask(mask); }
      for (let component = join(dir, "cache"); component !== root; component = dirname(component)) {
        assert.equal(statSync(component).mode & 0o777, 0o700, component);
      }
      assert.equal(statSync(root).mode & 0o777, 0o755, "an existing ancestor keeps its mode");
      const server = await serveGhReadBroker({ dir, broker: instance });
      try {
        assert.equal((await brokerRequest(server.socketPath, { op: "status" })).login, "octo");
      } finally { await server.close(); }
    }
  });

  test("W1-T10368: a dangling cache component is named, not thrown", async (t) => {
    for (const tail of ["", "remudero", "remudero/gh-broker", "remudero/gh-broker/cache"]) {
      const root = fixture(t);
      const cache = join(root, ".cache");
      const component = join(cache, tail);
      mkdirSync(dirname(component), { recursive: true });
      symlinkSync(join(root, "missing-target"), component);
      const result = await start({ HOME: root }, root);
      assert.equal(result.code, 2, result.output);
      assert.ok(result.output.startsWith(`gh-broker: cannot prepare cache component ${component}:`), result.output);
      assert.equal(result.output.trim().split("\n").length, 1, "one diagnostic, no stack");
      assert.equal(lstatSync(component).isSymbolicLink(), true, "the refused component stays intact");
    }
  });

  test("W1-T10368: a file in the cache hierarchy is refused by name", async (t) => {
    const root = fixture(t);
    const component = join(root, ".cache");
    writeFileSync(component, "keep");
    const result = await start({ HOME: root }, root);
    assert.equal(result.code, 2, result.output);
    assert.match(result.output, /not a directory/);
    assert.ok(result.output.includes(component));
    assert.equal(fs.readFileSync(component, "utf8"), "keep");
  });

  test("W1-T10368: a removed parent is named when the next component cannot be made", async (t) => {
    for (const replacedByFile of [false, true]) {
      const root = fixture(t);
      const component = join(root, ".cache");
      const mkdir = fs.mkdirSync;
      t.mock.method(fs, "mkdirSync", (path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
        if (path === join(component, "remudero")) {
          rmSync(component, { recursive: true });
          if (replacedByFile) writeFileSync(component, "replacement");
        }
        return mkdir(path, options);
      });
      syncBuiltinESMExports();
      try {
        const result = await start({ HOME: root }, root);
        assert.equal(result.code, 2, result.output);
        assert.ok(result.output.startsWith(`gh-broker: cannot prepare cache component ${component}:`), result.output);
      } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    }
  });

  test("W1-T10368: existing directories and directory symlinks keep their modes", async (t) => {
    const root = fixture(t);
    const target = join(root, "existing");
    mkdirSync(target, { mode: 0o755 });
    symlinkSync(target, join(root, ".cache"));
    const dir = ghBrokerDir({ HOME: root })!;
    const instance = broker(dir, root);
    assert.equal(statSync(target).mode & 0o777, 0o755);
    chmodSync(dir, 0o755);
    await assert.rejects(async () => {
      const unexpected = await serveGhReadBroker({ dir, broker: instance, uid: statSync(dir).uid + 1 });
      await unexpected.close();
    }, /belongs to uid/);
    assert.equal(statSync(dir).mode & 0o777, 0o755, "ownership refusal happens before chmod");
    const server = await serveGhReadBroker({ dir, broker: instance });
    try { assert.equal(statSync(dir).mode & 0o777, 0o700); }
    finally { await server.close(); }
    assert.equal(statSync(target).mode & 0o777, 0o755);
    assert.equal((await start({ HOME: root }, root)).code, 0, "the command still serves and exits normally");
  });

  test("W1-T10368: unrelated serve errors still reach the caller", async () => {
    const failure = new Error("cannot bind socket");
    await assert.rejects(ghBrokerCommand(["serve"], async () => { throw failure; }, { HOME: "/unused" }),
      (error) => error === failure);
  });
});
