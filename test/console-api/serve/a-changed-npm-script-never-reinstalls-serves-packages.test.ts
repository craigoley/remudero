// W1-T19328: serve judged a slot's packages by a hash of the whole package.json, so a pull request that changed only the
// command lines of eleven npm scripts made each slot and each new container install every package again, about 700 MB of
// npm beside the generation that still served. Scripts that an install never runs no longer count.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { hashInstallInputs, installHashMarkerPath } from "#src/lib/install-hash.js";
import { prepareSlotDeps, runCommand, type RunCommand } from "#src/lib/serve-slots.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Package = Record<string, unknown>;
const BASE: Package = { name: "slot", scripts: { test: "node --test" }, dependencies: { pkg: "1.0.0" } };
const marker = (dir: string): string => readFileSync(installHashMarkerPath(dir), "utf8");
const write = (dir: string, pkg: Package | string): void => writeFileSync(join(dir, "package.json"), typeof pkg === "string" ? pkg : JSON.stringify(pkg));

/** A slot whose packages this module installed, and a preparer that counts the installs. `npm` never touches the network. */
async function slot(t: TestContext, pkg: Package = BASE): Promise<{ dir: string; prepare: () => Promise<string>; installs: () => number }> {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}slot-packages-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write(dir, pkg);
  writeFileSync(join(dir, "package-lock.json"), "lock-1");
  let installs = 0;
  const run: RunCommand = async (command, args, cwd) => {
    if (command !== "npm") return runCommand(command, args, cwd);
    installs++;
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    return "";
  };
  const prepare = (): Promise<string> => prepareSlotDeps(dir, dir, run);
  assert.equal(await prepare(), "installed");
  return { dir, prepare, installs: () => installs };
}

test("W1-T19328: a changed npm script that no install runs keeps the slot's packages", async (t) => {
  const { dir, prepare, installs } = await slot(t);
  write(dir, { ...BASE, scripts: { test: "node --import tsx --test", lint: "eslint ." } });
  assert.notEqual(marker(dir), hashInstallInputs(dir), "the whole file did change");
  assert.equal(await prepare(), "reused");
  assert.equal(marker(dir), hashInstallInputs(dir), "the packages are marked for the present file, as every other reader expects");
  write(dir, { ...BASE, scripts: undefined });
  assert.equal(await prepare(), "reused", "also a second time, from a marker that moved");
  assert.equal(installs(), 1);
});

test("W1-T19328: every change that an install could see still reinstalls", async (t) => {
  const changes: Record<string, (dir: string) => void> = {
    "a dependency": (dir) => write(dir, { ...BASE, dependencies: { pkg: "1.0.1" } }),
    "an override": (dir) => write(dir, { ...BASE, overrides: { pkg: "1.0.0" } }),
    "the engines": (dir) => write(dir, { ...BASE, engines: { node: "24" } }),
    "the lock file": (dir) => writeFileSync(join(dir, "package-lock.json"), "lock-2"),
    "a file that does not parse": (dir) => write(dir, "{"),
  };
  for (const name of ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "dependencies"]) {
    changes[`a new ${name} script`] = (dir) => write(dir, { ...BASE, scripts: { test: "node --test", [name]: "node setup.mjs" } });
  }
  for (const [what, change] of Object.entries(changes)) {
    const { dir, prepare, installs } = await slot(t);
    change(dir);
    assert.equal(await prepare(), "installed", what);
    assert.equal(installs(), 2, what);
  }
  // Control: beside all these, the one change that no install sees is told apart.
  const script = await slot(t);
  write(script.dir, { ...BASE, scripts: { test: "node --test", lint: "eslint ." } });
  assert.equal(await script.prepare(), "reused", "a script that no install runs");
  const own = { ...BASE, scripts: { postinstall: "npm run setup", setup: "node one.mjs" } };
  const { dir, prepare } = await slot(t, own);
  write(dir, { ...own, scripts: { ...own.scripts, setup: "node two.mjs" } });
  assert.equal(await prepare(), "installed", "a script that an install script may start");
});

test("W1-T19328: an install that another program marked since proves nothing", async (t) => {
  const { dir, prepare, installs } = await slot(t);
  writeFileSync(installHashMarkerPath(dir), "marked by another program");
  assert.equal(await prepare(), "installed");
  rmSync(`${installHashMarkerPath(dir)}-effect`);
  assert.equal(await prepare(), "reused", "packages marked before this rule are kept");
  assert.ok(existsSync(`${installHashMarkerPath(dir)}-effect`), "and from then on know what they depended on");
  write(dir, { ...BASE, scripts: { test: "changed" } });
  assert.equal(await prepare(), "reused");
  assert.equal(installs(), 2);
});
