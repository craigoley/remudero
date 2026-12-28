import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const check = join(REPO_ROOT, "scripts", "check.mjs");
const writer = join(REPO_ROOT, "scripts", "typecheck.mjs");
const launcher = join(REPO_ROOT, "src", "lib", "static-record-launch.ts");

test("W1-T19094 criterion 1: check typecheck command runs typecheck.mjs through the record launcher under the node command name", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { typecheckCommand } from "#scripts/check.mjs";
    console.log(JSON.stringify(typecheckCommand(${JSON.stringify(writer)}, ${JSON.stringify(launcher)})));
  `], { cwd: REPO_ROOT, encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    "node", "--import", "tsx", launcher, "--", "node", "--import", "tsx", writer,
  ]);
});

test("W1-T19094 criterion 2: the no-target refusal still exits 2 before any child starts", () => {
  const result = spawnSync(process.execPath, [check], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 10_000,
    env: { ...process.env, PATH: "/nonexistent" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /no test target given/);
  assert.doesNotMatch(result.stderr, /could not run/);
  assert.equal(result.stdout, "");
});

test("W1-T19094 criterion 3: a failing scoped test still exits 1 and the typecheck step still reports", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-check-writer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preload = join(root, "observe-writer.mjs");
  mkdirSync(join(root, "test", "setup"), { recursive: true });
  writeFileSync(join(root, "test", "setup", "tmp-hygiene.ts"), "export {};\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  writeFileSync(join(root, "scoped.test.mjs"), `
    import { test } from "node:test";
    test("scoped failure", () => { throw new Error("intentional scoped failure"); });
  `);
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: { allowJs: true, types: [] }, files: ["scoped.test.mjs"],
  }));
  writeFileSync(preload, `
    if (process.argv[1] === ${JSON.stringify(writer)}) {
      console.log("writer record:", process.env.RMD_STATIC_RECORD_NAME);
    }
  `);

  const result = spawnSync(process.execPath, [check, "scoped.test.mjs"], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`,
      NODE_TEST_CONTEXT: undefined,
      NODE_V8_COVERAGE: "",
      RMD_STATIC_RECORD_NAME: undefined,
      RMD_TEST_SLOT_DIR: join(root, "typecheck-slots"),
    },
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, /intentional scoped failure/);
  assert.match(result.stdout, /scoped tests\s*: FAIL \(exit 1\)/);
  assert.match(result.stdout, /typecheck\s*: PASS/);
  assert.match(result.stdout, /writer record: static-[a-f0-9-]{36}\.json/);
});
