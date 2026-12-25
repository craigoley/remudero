import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ensureDepsAsync, refreshProofToolchain, refreshProofToolchainAsync, registerReviewerCheckout } from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REFRESHES = [["sync", async (cwd: string) => refreshProofToolchain(cwd)], ["async", (cwd: string) => refreshProofToolchainAsync(cwd)]] as const;

const PARENT_PATH = process.env.PATH ?? "";

/** A review checkout whose own package script writes `script-ran` beside its checkout. */
function checkout(t: TestContext, pnpm = false) {
  const root = ownedFixtureDir(t, "rmd-w18892-").dir;
  const cwd = join(root, "checkout");
  mkdirSync(cwd);
  const ran = join(root, "script-ran");
  const scripts = { postinstall: `node -e "require('fs').writeFileSync(process.argv[1], '')" ${ran}` };
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "fx", version: "1.0.0", private: true, scripts, ...(pnpm ? { packageManager: "pnpm@10.0.0" } : {}) }));
  if (pnpm) writeFileSync(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  else writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ name: "fx", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "fx", version: "1.0.0", hasInstallScript: true } } }));
  registerReviewerCheckout(cwd);
  return { root, cwd, ran };
}

/** Puts recording stand-ins for the package managers first on PATH; `calls` reads what each was started with. */
function recordInstalls(t: TestContext, root: string) {
  const bin = join(root, "bin"), log = join(root, "calls.ndjson");
  mkdirSync(bin);
  for (const name of ["npm", "corepack"]) {
    writeFileSync(join(bin, name), `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: ${JSON.stringify(name)}, args: process.argv.slice(2), env: process.env }) + "\\n");\n`);
    chmodSync(join(bin, name), 0o755);
  }
  t.after(() => { process.env.PATH = PARENT_PATH; delete process.env.RMD_TEST_PARENT_MARKER; });
  Object.assign(process.env, { PATH: `${bin}${delimiter}${PARENT_PATH}`, RMD_TEST_PARENT_MARKER: "seen" });
  return () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { tool: string; args: string[]; env: Record<string, string> });
}

test("W1-T18892: a refresh installs without running the checkout's package scripts", async (t) => {
  for (const [name, refresh] of REFRESHES) {
    const { cwd, ran } = checkout(t);
    assert.equal(await refresh(cwd), true, `control: the real package manager installed (${name})`);
    assert.ok(existsSync(join(cwd, "node_modules", ".rmd-install-hash")), "control: the refreshed install is in place");
    assert.equal(existsSync(ran), false, name);
  }
});

test("W1-T18892: a refresh starts npm with the arguments and environment of the first install", async (t) => {
  for (const [name, refresh] of REFRESHES) {
    const { root, cwd } = checkout(t);
    const calls = recordInstalls(t, root);
    // A checkout this process did not register installs with npm directly, which is the first install without a seed store.
    const first = join(root, "first");
    mkdirSync(first);
    for (const file of ["package.json", "package-lock.json"]) writeFileSync(join(first, file), readFileSync(join(cwd, file)));
    await ensureDepsAsync(first);
    assert.equal(await refresh(cwd), true, name);
    const [install, refreshed, ...more] = calls();
    assert.ok(install && refreshed);
    assert.equal(more.length, 0);
    assert.ok(install.args.includes("--ignore-scripts"), "control: this is the proof install");
    assert.deepEqual(refreshed, install, name);
    assert.equal(refreshed.env.RMD_TEST_PARENT_MARKER, undefined, "a variable of this process does not reach the install");
  }
});

test("W1-T18892: a pnpm checkout's refresh keeps the settings of its first install", async (t) => {
  const { root, cwd } = checkout(t, true);
  const calls = recordInstalls(t, root);
  for (const [, refresh] of REFRESHES) assert.equal(await refresh(cwd), true);
  assert.equal(calls().length, 2);
  for (const call of calls()) {
    assert.equal(call.tool, "corepack");
    assert.ok(call.args.includes("--ignore-scripts") && call.args.includes("--ignore-pnpmfile"));
    assert.equal(call.env.RMD_TEST_PARENT_MARKER, undefined);
  }
});
