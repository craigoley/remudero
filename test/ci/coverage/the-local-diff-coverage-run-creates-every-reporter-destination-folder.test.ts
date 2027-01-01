import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
// @ts-expect-error The exercised script is a plain .mjs without a declaration file.
import * as local from "#scripts/diff-coverage-local.mjs";

const DESTINATION = "--test-reporter-destination=";

test("W1-T13423 criterion 1: every CI file reporter folder exists before the instrumented spawn with external --lcov", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t13423-"));
  try {
    const cwd = join(dir, "tree");
    const lcov = join(dir, "outside", "lcov.info");
    const flags: string[] = local.extractCoverageFlags(local.readCiYaml());
    let calls = 0;
    const status = local.main(["--lcov", lcov, "test/example.test.ts"], {
      runInstrumentedTests: (args: string[], path: string, options: object) => {
        assert.equal(existsSync(join(cwd, "coverage")), false);
        const expected = flags.map((flag) => flag === `${DESTINATION}coverage/lcov.info` ? `${DESTINATION}${lcov}` : flag);
        assert.deepEqual(args, [...expected, "test/example.test.ts"]);
        return local.runInstrumentedTests(args, path, {
          ...options, cwd,
          spawn: (_command: string, actual: string[]) => {
            calls++;
            assert.deepEqual(actual, args);
            for (const flag of args.filter((arg) => arg.startsWith(DESTINATION))) {
              const destination = flag.slice(DESTINATION.length);
              if (destination === "stdout" || destination === "stderr") continue;
              assert.ok(existsSync(dirname(resolve(cwd, destination))), `missing reporter folder: ${destination}`);
            }
            writeFileSync(join(cwd, "coverage/test-durations.json"), "{}");
            return { status: 7 };
          },
        });
      },
      statLcov: () => ({ size: 1 }),
      log: () => {}, error: () => {},
    });
    assert.equal(calls, 1);
    assert.equal(status, 7);
    assert.equal(readFileSync(join(cwd, "coverage/test-durations.json"), "utf8"), "{}");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T13423 criterion 2: flags stay CI's own, streams create no folders, and dry or faked runs create nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t13423-"));
  try {
    const lcov = join(dir, "outside", "lcov.info");
    const extra = join(dir, "auxiliary", "nested", "report.txt");
    const yaml = local.readCiYaml().replace("--test-reporter=spec", `--test-reporter=spec --test-reporter-destination=${extra} --test-reporter=spec`);
    const flags: string[] = local.extractCoverageFlags(yaml);
    const expected = flags.map((flag) => flag === `${DESTINATION}coverage/lcov.info` ? `${DESTINATION}${lcov}` : flag);
    const deps = {
      readCiYaml: () => yaml,
      runInstrumentedTests: (args: string[]) => {
        assert.deepEqual(args, [...expected, "test/example.test.ts"]);
        assert.deepEqual(readdirSync(dir), []);
        return { status: 7 };
      },
      statLcov: () => ({ size: 1 }),
      log: () => {}, error: () => {},
    };
    assert.equal(local.main(["--dry-run", "--lcov", lcov, "test/example.test.ts"], {
      ...deps, runInstrumentedTests: () => assert.fail("dry run must not run"),
    }), 0);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(local.main(["--lcov", lcov, "test/example.test.ts"], deps), 7);
    assert.deepEqual(readdirSync(dir), []);
    local.runInstrumentedTests(expected, lcov, {
      cwd: dir,
      spawn: (_command: string, args: string[]) => {
        assert.deepEqual(args, expected);
        assert.ok(existsSync(dirname(extra)));
        assert.equal(existsSync(join(dir, "stdout")), false);
        assert.equal(existsSync(join(dir, "stderr")), false);
        assert.deepEqual(readdirSync(dir).sort(), ["auxiliary", "coverage", "outside"]);
        return { status: 7 };
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reporter folders are writable by the real child process", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t13423-"));
  try {
    const destination = "coverage/test-durations.json";
    const result = local.runInstrumentedTests([
      "--test-reporter=spec", `${DESTINATION}${destination}`,
      "-e", `require('node:fs').writeFileSync(${JSON.stringify(destination)}, '{}')`,
    ], join(dir, "outside", "lcov.info"), { cwd: dir });
    assert.equal(result.status, 0);
    assert.equal(readFileSync(join(dir, destination), "utf8"), "{}");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
