// @census-reads: hooks/deny-floor.sh — the suite pipes commands to the hook; its checkouts are temp fixtures
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const hook = join(REPO_ROOT, "hooks/deny-floor.sh");
const preload = "--import ./test/setup/tmp-hygiene.ts";
const suite = "test/deny-floor.test.ts";
const locks = ["lockf -k -t 1500 /tmp/rmd-test.lock", "flock -w 1500 /tmp/rmd-test.lock"];
const wrappers = ["", "env FOO=1 ", "nice -n 10 ", "timeout -k 5 600 "];
const variableRuns = [
  (node: string) => `suite=${suite}; ${node} $suite`,
  (node: string) => `suite=${suite}; ${node} "$suite"`,
  (node: string) => `set -- ${suite}; ${node} "$@"`,
  (node: string) => `for suite in ${suite}; do ${node} "$suite"; done`,
  (node: string) => `run() { ${node} "$@"; }; run ${suite}`,
  (node: string) => `function run { ${node} "$@"; }; run ${suite}`,
];

function run(command: string, cwd: string) {
  const result = spawnSync("bash", [hook], {
    input: JSON.stringify({ tool_name: "Bash", cwd, tool_input: { command } }),
    encoding: "utf8",
    env: { ...process.env, RMD_DENY_FLOOR_ONLY: "" },
  });
  assert.ifError(result.error);
  return result;
}

function checkout(t: TestContext) {
  // Rule 12 also sees live runners in the payload cwd. Give rule 15 its own checkout fixture.
  const root = ownedFixtureDir(t, "deny-floor-locked-run").dir;
  const setup = join(root, "test", "setup");
  mkdirSync(setup, { recursive: true });
  writeFileSync(join(setup, "tmp-hygiene.ts"), "export {};\n");
  return {
    refused(command: string, message: RegExp) {
      const { status, stderr } = run(command, root);
      assert.equal(status, 2, `${command}\n${stderr}`);
      assert.match(stderr, message, command);
    },
    allowed(command: string, cwd = root) {
      const { status, stderr } = run(command, cwd);
      assert.equal(status, 0, `${command}\n${stderr}`);
    },
  };
}

const missingPreload = /without the setup preload \(W1-T6030\)/;

test("W1-T17111 criterion 1: lockf and flock runs need the preload through command wrappers", (t) => {
  const { refused } = checkout(t);
  for (const lock of locks) {
    for (const wrapper of wrappers) {
      refused(`${lock} ${wrapper}node --import tsx --test ${suite}`, missingPreload);
    }
  }
  for (const lock of [
    'lockf -kt1500 "/tmp/rmd test.lock"',
    'flock -xw 1500 -- "/tmp/rmd test.lock"',
    "flock --timeout=1500 --conflict-exit-code 75 /tmp/rmd-test.lock",
  ]) {
    refused(`${lock} node --import tsx --test ${suite}`, missingPreload);
  }
});

test("W1-T17111 criterion 2: shell operands name repository tests in simple commands, loops and functions", (t) => {
  const { refused } = checkout(t);
  for (const command of variableRuns) {
    refused(command("node --import tsx --test"), missingPreload);
  }
});

test("W1-T17111 criterion 3: locked coverage runs require source maps", (t) => {
  const { allowed, refused } = checkout(t);
  for (const lock of locks) {
    refused(`${lock} node --experimental-test-coverage --import tsx ${preload} --test ${suite}`,
      /coverage run without --enable-source-maps \(W1-T4915\)/);
    allowed(`${lock} node --experimental-test-coverage --enable-source-maps --import tsx ${preload} --test ${suite}`);
  }
});

test("W1-T17111 criterion 4: preloaded runs and commands outside the rule remain allowed", (t) => {
  const { allowed } = checkout(t);
  for (const lock of locks) {
    for (const wrapper of wrappers) {
      allowed(`${lock} ${wrapper}node --import tsx ${preload} --test ${suite}`);
    }
    allowed(`${lock} env NODE_OPTIONS="${preload}" node --import tsx --test ${suite}`);
    allowed(`${lock} printf '%s\\n' 'node --test ${suite}'`);
  }
  for (const command of variableRuns) {
    allowed(command(`node --import tsx ${preload} --test`));
    allowed(command(`NODE_OPTIONS="${preload}" node --import tsx --test`));
  }
  const outside = ownedFixtureDir(t, "deny-floor-outside").dir;
  allowed(variableRuns[0]("node --import tsx --test"), outside);
  allowed(`echo '${locks[0]} node --test "$suite"'`);
  allowed(`flock /tmp/rmd-test.lock -c 'node --import tsx --test ${suite}'`);
  allowed('node --test --test-name-pattern "$pattern"');
  allowed('node --test --test-global-setup "$setup"');
  allowed('node --test > "$log"');
  allowed("node --test '$suite'");
  allowed('node scripts/example.mjs --test "$option"');
});
