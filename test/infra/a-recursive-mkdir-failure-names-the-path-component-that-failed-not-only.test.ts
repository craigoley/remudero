import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { configPath, loadConfig } from "#src/lib/config.js";
import { mkdirNamingComponent } from "#src/lib/mkdir-named.js";

function fixture(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-mkdir-named-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function obstructConfig(t: TestContext): { component: string; directory: string } {
  const home = fixture(t);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const component = join(home, ".config");
  writeFileSync(component, "");
  return { component, directory: join(component, "remudero") };
}

test("W1-T19702 criterion 1: an unwritable parent is named as the component that failed", {
  skip: process.getuid?.() === 0 ? "root bypasses directory mode restrictions" : false,
}, (t) => {
  const parent = join(fixture(t), "unwritable");
  mkdirSync(parent);
  try {
    const leaf = join(parent, "missing", "leaf");
    for (const mode of [0o500, 0o400]) {
      chmodSync(parent, mode);
      assert.throws(() => mkdirNamingComponent(leaf), {
        code: "EACCES",
        message: `mkdir ${leaf} failed at ${parent}: EACCES`,
      });
    }
  } finally {
    chmodSync(parent, 0o700);
  }
});

test("W1-T19702 criterion 2: a file where a directory must be is named as the failing component", (t) => {
  const dir = fixture(t);
  const file = join(dir, "file");
  writeFileSync(file, "");
  const link = join(dir, "link");
  symlinkSync(file, link);
  const leaf = join(link, "missing", "leaf");
  assert.throws(() => mkdirNamingComponent(leaf), {
    message: `mkdir ${leaf} failed at ${link}: ENOTDIR`,
  });
});

test("W1-T19702 criterion 3: the named error keeps the errno code and the original cause", (t) => {
  const file = join(fixture(t), "file");
  writeFileSync(file, "");
  const leaf = join(file, "leaf");
  assert.throws(() => mkdirNamingComponent(leaf), (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, "ENOTDIR");
    assert.ok(error.cause instanceof Error);
    const cause = error.cause as NodeJS.ErrnoException;
    assert.equal(cause.code, error.code);
    assert.equal(cause.syscall, "mkdir");
    assert.equal(cause.path, leaf);
    return true;
  });
});

test("unresolved symlinks leave the original mkdir errno and fall back to the leaf", (t) => {
  const dir = fixture(t);
  const loop = join(dir, "loop");
  const dangling = join(dir, "dangling");
  symlinkSync(loop, loop);
  symlinkSync(join(dir, "absent"), dangling);
  for (const [link, code] of [[loop, "ELOOP"], [dangling, "ENOENT"]]) {
    const leaf = join(link, "leaf");
    assert.throws(() => mkdirNamingComponent(leaf), {
      code,
      message: `mkdir ${leaf} failed at ${leaf}: ${code}`,
    });
  }
});

test("W1-T19702 criterion 4: a config directory that cannot be created names its failing component", (t) => {
  const { component, directory } = obstructConfig(t);
  assert.throws(loadConfig, { message: `mkdir ${directory} failed at ${component}: ENOTDIR` });
});

test("W1-T19702 criterion 5: loadConfig keeps the errno code of a failed config-directory creation", (t) => {
  obstructConfig(t);
  assert.throws(loadConfig, { code: "ENOTDIR" });
});

test("W1-T19702 criterion 6: a creatable config directory is created and its config read as before", (t) => {
  const home = fixture(t);
  const claudeBin = join(home, "claude");
  writeFileSync(claudeBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const { HOME: previousHome, PATH: previousPath } = process.env;
  process.env.HOME = home;
  process.env.PATH = [home, previousPath ?? ""].join(delimiter);
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  assert.deepEqual(loadConfig(), { claudeBin, root: join(home, "Remudero") });
  const config = { claudeBin, root: join(home, "custom-root") };
  writeFileSync(configPath(), JSON.stringify(config));
  assert.deepEqual(loadConfig(), config);
});
