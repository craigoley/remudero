import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { withTempDir } from "#src/lib/tmp.js";

// Mode bits do not bind root, so the read-only shapes below cannot be reproduced there.
const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

/** The shape a dependency seed is left in: a 555 folder holding a 400 file. */
function leaveReadOnlyTree(dir: string): void {
  const seed = join(dir, "seed");
  fs.mkdirSync(seed);
  fs.writeFileSync(join(seed, "pkg.json"), "{}");
  fs.chmodSync(join(seed, "pkg.json"), 0o400);
  fs.chmodSync(seed, 0o555);
}

describe("withTempDir with a read-only tree", { skip: asRoot }, () => {
  let sandbox: string;
  let savedTmpdir: string | undefined;
  let warnings: string[];

  beforeEach(() => {
    sandbox = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "rmd-t17356-"));
    savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = sandbox;
    warnings = [];
    mock.method(process, "emitWarning", (warning: unknown) => {
      warnings.push(String(warning));
    });
  });

  afterEach(() => {
    mock.restoreAll();
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
    fs.chmodSync(sandbox, 0o700);
    for (const name of fs.readdirSync(sandbox)) {
      const seed = join(sandbox, name, "seed");
      if (fs.existsSync(seed)) fs.chmodSync(seed, 0o755);
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test("W1-T17356 criterion 1: a read-only tree in the dir is removed and the work's value returned", async () => {
    let seen = "";
    const value = await withTempDir("t17356", (dir) => {
      seen = dir;
      leaveReadOnlyTree(dir);
      return "the work's value";
    });
    assert.equal(value, "the work's value");
    assert.equal(fs.existsSync(seen), false, "the dir holding the read-only tree is gone");
    assert.deepEqual(warnings, []);
  });

  test("W1-T17356 criterion 2: a rejecting work with a read-only tree rejects with its own error", async () => {
    let seen = "";
    const own = new Error("the work failed");
    await assert.rejects(
      withTempDir("t17356", (dir) => {
        seen = dir;
        leaveReadOnlyTree(dir);
        throw own;
      }),
      (error: unknown) => error === own,
    );
    assert.equal(fs.existsSync(seen), false, "the dir holding the read-only tree is gone");
  });

  test("W1-T17356 criterion 3: a dir that cannot be removed never replaces the result and is reported once", async () => {
    let seen = "";
    const value = await withTempDir("t17356", (dir) => {
      seen = dir;
      fs.chmodSync(sandbox, 0o555); // the parent of the dir: nothing under it can be unlinked
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(fs.existsSync(seen), true, "the dir is left for sweepStaleTempDirs");
    assert.equal(warnings.length, 1, `one warning, got: ${JSON.stringify(warnings)}`);
    assert.ok(warnings[0].includes(seen), "the warning names the kept dir");
    assert.match(warnings[0], /EACCES/, "the warning carries removeOwnedTree's reason");

    warnings.length = 0;
    fs.chmodSync(sandbox, 0o700); // so the next dir can be made
    const own = new Error("the work failed too");
    await assert.rejects(
      withTempDir("t17356", () => {
        fs.chmodSync(sandbox, 0o555);
        throw own;
      }),
      (error: unknown) => error === own,
    );
    assert.equal(warnings.length, 1);
  });
});
