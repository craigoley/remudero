import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {REPO_ROOT} from '#test/helpers/repo-root.js';
// @ts-expect-error The JavaScript module has no declaration file.
import * as lowFootprint from '#scripts/lib/author-low-footprint.mjs';

const {runLowFootprintAuthor} = lowFootprint as {
  runLowFootprintAuthor: (argv: string[], deps: object) => Promise<number>;
};
const pin = process.versions.node === '99.1.2' ? '99.1.3' : '99.1.2';
const entry = join(REPO_ROOT, 'scripts/preflight-author.mjs');
const argv = ['--low-footprint', '--scratch-mib', '32', '--timeout-ms', '30000',
  '--head-ref', 'run-W1-T13775-fixture', '--test', 'test/a.test.ts'];

function fixture(t: TestContext, version = pin) {
  const root = mkdtempSync(join(tmpdir(), 'rmd-low-node-pin-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  writeFileSync(join(root, '.nvmrc'), `v${version}\n`);
  const home = join(root, 'home');
  const candidate = join(home, '.local/opt', `node-v${version}`, 'bin/node');
  const stdout: string[] = [], stderr: string[] = [];
  t.mock.method(console, 'log', (line: string) => {stdout.push(line);});
  t.mock.method(console, 'error', (line: string) => {stderr.push(line);});
  const unexpected = t.mock.fn(() => {throw new Error('parent started author work');});
  const deps = {root, entry, platform: 'darwin', pinnedNode: {home, env: {}},
    command: unexpected, acquire: unexpected, makeScratch: unexpected};
  return {root, candidate, stdout, stderr, unexpected, deps};
}

function standInNode(candidate: string, version: string) {
  const bin = dirname(candidate);
  mkdirSync(bin, {recursive: true});
  writeFileSync(candidate, [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then echo "v${version}"; exit 0; fi`,
    'printf \'%s\\n\' "$@" > "$(dirname "$0")/argv.txt"',
    'printf \'%s\' "$T13775_PROBE" > "$(dirname "$0")/env.txt"',
    'exit 7',
    '',
  ].join('\n'), {mode: 0o755});
  return {argvPath: join(bin, 'argv.txt'), envPath: join(bin, 'env.txt')};
}

test('W1-T13775 criterion 1: the installed pin receives the same invocation and owns the receipt', async t => {
  const {root, candidate, stdout, stderr, unexpected, deps} = fixture(t);
  const child = standInNode(candidate, pin);
  const saved = process.env.T13775_PROBE;
  t.after(() => {
    if (saved === undefined) delete process.env.T13775_PROBE;
    else process.env.T13775_PROBE = saved;
  });
  process.env.T13775_PROBE = 'inherited by the re-run';

  const status = await runLowFootprintAuthor(argv, deps);
  assert.equal(status, 7, JSON.stringify({stdout, stderr, spawned: existsSync(child.argvPath)}));
  const receivedArgs = readFileSync(child.argvPath, 'utf8').split('\n').slice(0, -1);
  assert.deepEqual(receivedArgs, [...process.execArgv, entry, ...argv]);
  assert.equal(readFileSync(child.envPath, 'utf8'), 'inherited by the re-run');
  assert.deepEqual(stdout, []);
  assert.deepEqual(stderr, [`author preflight: Node ${process.versions.node} is not the .nvmrc pin ${pin}; re-running under Node ${pin} at ${candidate}`]);
  assert.equal(existsSync(join(root, 'coverage')), false);
  assert.equal(unexpected.mock.callCount(), 0);
});

test('W1-T13775 criterion 2: absent and wrong-version installs refuse with the shared remedy', async t => {
  for (const scenario of ['absent', 'wrong-version']) {
    await t.test(scenario, async sub => {
      const {candidate, stdout, stderr, unexpected, deps} = fixture(sub);
      if (scenario === 'wrong-version') standInNode(candidate, '0.0.1');
      const spawn = sub.mock.fn(() => ({stdout: 'v0.0.1\n', status: 0}));
      assert.equal(await runLowFootprintAuthor(argv, {...deps, spawn}), 3);
      assert.equal(stdout.length, 1);
      const {verdict, error} = JSON.parse(stdout[0]!);
      assert.equal(verdict, 'refused');
      assert.ok(error.startsWith(`Node ${pin} required; got ${process.versions.node}. `), error);
      assert.ok(error.includes(`Elsewhere, install Node ${pin}`), error);
      assert.ok(error.includes(`https://nodejs.org/dist/v${pin}/SHASUMS256.txt`), error);
      if (scenario === 'wrong-version') assert.ok(error.includes(`${candidate} reads v0.0.1`), error);
      assert.deepEqual(spawn.mock.calls.map(call => call.arguments), scenario === 'absent'
        ? [] : [[candidate, ['--version'], {encoding: 'utf8'}]]);
      assert.deepEqual(stderr, []);
      assert.equal(unexpected.mock.callCount(), 0);
    });
  }
});

test('W1-T13775 criterion 3: the chosen executable is probed once and never relaunched into itself', async t => {
  const {candidate, stdout, stderr, unexpected, deps} = fixture(t);
  standInNode(candidate, pin);
  const spawn = t.mock.fn(() => ({stdout: `v${pin}\n`, status: 0}));
  assert.equal(await runLowFootprintAuthor(argv, {
    ...deps, pinnedNode: {...deps.pinnedNode, execPath: candidate}, spawn,
  }), 3);
  assert.deepEqual(spawn.mock.calls.map(call => call.arguments), [[candidate, ['--version'], {encoding: 'utf8'}]]);
  const {verdict, error} = JSON.parse(stdout[0]!);
  assert.equal(verdict, 'refused');
  assert.match(error, /it is not re-run again/);
  assert.deepEqual(stderr, []);
  assert.equal(unexpected.mock.callCount(), 0);
});

test('the low-footprint run on the pin starts author validation without probing another Node', async t => {
  const {stdout, stderr, deps} = fixture(t, process.versions.node);
  const command = t.mock.fn(() => 'dirty tree');
  const spawn = t.mock.fn();
  assert.equal(await runLowFootprintAuthor(argv, {...deps, command, spawn}), 3);
  assert.deepEqual(command.mock.calls.map(call => call.arguments), [
    ['git', ['status', '--porcelain'], {cwd: deps.root, maxBuffer: 1 << 28}],
  ]);
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(JSON.parse(stdout[0]!).error, 'commit the author tree first');
  assert.deepEqual(stderr, []);
});

test('a low-footprint re-run that cannot start or ends by signal refuses and names the executable', async t => {
  for (const [result, reason] of [
    [{error: new Error('spawn EACCES')}, 'could not start: spawn EACCES'],
    [{signal: 'SIGTERM'}, 'ended by signal SIGTERM'],
  ] as const) {
    await t.test(reason, async sub => {
      const {candidate, stdout, unexpected, deps} = fixture(sub);
      standInNode(candidate, pin);
      const spawn = sub.mock.fn((_file: string, args: string[], _options: {stdio?: string; env?: NodeJS.ProcessEnv}) =>
        args[0] === '--version' ? {stdout: `v${pin}\n`, status: 0} : {status: null, ...result});
      assert.equal(await runLowFootprintAuthor(argv, {...deps, spawn}), 3);
      const [file, args, options] = spawn.mock.calls[1]!.arguments;
      assert.equal(file, candidate);
      assert.deepEqual(args, [...process.execArgv, entry, ...argv]);
      assert.equal(options.stdio, 'inherit');
      assert.ok(options.env === process.env);
      assert.equal(stdout.length, 1);
      const {verdict, error} = JSON.parse(stdout[0]!);
      assert.equal(verdict, 'refused');
      assert.equal(error, `the re-run under Node ${pin} (${candidate}) ${reason}`);
      assert.equal(unexpected.mock.callCount(), 0);
    });
  }
});
