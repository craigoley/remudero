import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ownedFixtureDir } from '#test/helpers/owned-fixture-dir.js';
import { REPO_ROOT } from '#test/helpers/repo-root.js';

const pin = readFileSync(join(REPO_ROOT, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
const mismatch = `${Number(pin.split('.')[0]) + 1}.0.0`;
const loadMarker = 'COVERAGE_INTERNAL_LOADED';

function probe(version: string): string {
  return 'data:text/javascript,' + encodeURIComponent(`
    import Module from 'node:module';
    Object.defineProperty(process, 'version', { value: ${JSON.stringify('v' + version)} });
    Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} });
    const load = Module._load;
    Module._load = function(id, ...args) {
      if (id === 'internal/test_runner/coverage') console.error(${JSON.stringify(loadMarker)});
      return load.call(this, id, ...args);
    };
  `);
}

function rawFixture(t: TestContext) {
  assert.equal(process.version.replace(/^v/, ''), pin, `coverage probes require Node ${pin}; running ${process.version}`);
  const { dir } = ownedFixtureDir(t, 'w1-t14119-');
  copyFileSync(join(REPO_ROOT, '.nvmrc'), join(dir, '.nvmrc'));
  const raw = join(dir, 'raw');
  mkdirSync(raw);
  const source = join(dir, 'covered.mjs');
  writeFileSync(source, 'export function covered(n) { return n + 1; }\ncovered(1);\n');
  const child = spawnSync(process.execPath, [source], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', NODE_V8_COVERAGE: raw },
  });
  assert.equal(child.status, 0, child.stderr);
  const reports = readdirSync(raw).filter(file => /^coverage-\d+-\d{13}-\d+\.json$/.test(file));
  assert.equal(reports.length, 1, 'positive control: Node wrote a real V8 report');
  // Two reports force the production parallel premap path through firstDefineTexts.
  copyFileSync(join(raw, reports[0]!), join(raw, 'coverage-1-0000000000000-0.json'));
  return { dir, raw };
}

function run(script: string, version: string, cwd: string, args: string[]) {
  const child = spawnSync(process.execPath, ['--expose-internals', '--import', probe(version),
    join(REPO_ROOT, 'scripts', script), ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '', NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: '' },
  });
  assert.ifError(child.error);
  return { status: child.status, output: child.stdout + child.stderr };
}

test('W1-T14119 criterion 1: coverage rebuild refuses a mismatched Node and names both versions before loading internals', (t) => {
  const { dir, raw } = rawFixture(t);
  for (const version of [mismatch, pin]) {
    const output = join(dir, `rebuild-${version}.info`);
    const child = run('test-with-retry.mjs', version, dir, ['--rebuild-coverage', raw,
      '--test-reporter', 'lcov', '--test-reporter-destination', output]);
    assert.equal(child.status, version === pin ? 0 : 1, child.output);
    assert.equal(existsSync(output), version === pin, child.output);
    assert.equal(child.output.includes(loadMarker), version === pin, child.output);
    if (version !== pin) assert.ok(child.output.includes(`repository-pinned Node ${pin}; running ${mismatch}`), child.output);
    else assert.match(readFileSync(output, 'utf8'), /SF:.*covered\.mjs/);
  }
});

test('W1-T14119 criterion 2: every merger entry refuses a mismatched Node before loadTestCoverage, including parallel premap', async (t) => {
  const { dir, raw } = rawFixture(t);
  for (const mode of ['--output', '--compact-output', '--premap-output']) {
    await t.test(mode, () => {
      for (const version of [mismatch, pin]) {
        const output = join(dir, `${mode.slice(2)}-${version}`);
        const child = run('coverage-merge-ratchet.mjs', version, dir, [mode, output,
          ...(mode === '--premap-output' ? ['--premap-parts', '2'] : []), raw]);
        assert.equal(child.status, version === pin ? 0 : 1, child.output);
        assert.equal(child.output.includes(loadMarker), version === pin, child.output);
        if (version !== pin) assert.ok(child.output.includes(`repository-pinned Node ${pin}; running ${mismatch}`), child.output);
        else assert.ok(existsSync(output), child.output);
      }
    });
  }
});
