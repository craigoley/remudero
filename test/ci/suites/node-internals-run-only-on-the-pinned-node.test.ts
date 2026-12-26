import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ownedFixtureDir } from '#test/helpers/owned-fixture-dir.js';
import { REPO_ROOT } from '#test/helpers/repo-root.js';
// @ts-expect-error — plain .mjs, no declaration file.
import { main } from '#scripts/test-with-retry.mjs';

// @source-text-subject: this census inventories literal internal API references and their guards.
// @census-reads: src/ scripts/ test/ .github/ docs/ plan/ — inventory spans all tracked references.
// Every addition needs review of its pin guard before joining this closed inventory, including
// callers that delegate to a guarded script. Documentation and non-coverage internals stay visible.
const internalReferences = [
  '.github/workflows/ci.yml',
  '.github/workflows/coverage-nightly.yml',
  'docs/deploy-image-forensics.md',
  'docs/forensics/coverage-merge-shard-line-outside-aggregate.md',
  'plan/tasks.d/W1-T10263-check-test-test-the-daemon-restarts-for-freshness-at-its-cheapest-moment.yaml',
  'plan/tasks.d/W1-T11020-check-ci-log-coverage-shard-wn-tn-both-fix-rung-push-deps-pass-expectedh.yaml',
  'plan/tasks.d/W1-T11049-check-ci-log-coverage-shard-an-ordinary-recycle-preserves-a-non-empty-ou.yaml',
  'plan/tasks.d/W1-T11051-check-ci-log-test-slow-shard-red-with-no-failing-test.yaml',
  'plan/tasks.d/W1-T11186-check-test-test-now-view-test-ts.yaml',
  'plan/tasks.d/W1-T11997-check-test-test-preflight-author-sizes-its-selection-by-reach-and-host-c.yaml',
  'plan/tasks.d/W1-T13275-the-nightly-coverage-merge-reads-premapped-shards-so-it-fits-its-ceiling.yaml',
  'plan/tasks.d/W1-T14306-the-coverage-repair-child-runs-without-concurrent-compilation.yaml',
  'plan/tasks.d/W1-T2770-a-fully-green-ci-parity-is-unachievable-until-the-image-node-matches-the-pin.yaml',
  'plan/tasks.d/W1-T5882-the-code-behaves-the-same-on-node-22-and-node-24.yaml',
  'plan/tasks.d/W1-T9481-a-line-any-process-ran-keeps-its-hits-through-the-coverage-merge.yaml',
  'plan/tasks.d/W1-T9821-a-worker-spawn-names-its-site-without-source-maps.yaml',
  'plan/tasks.d/W1-T9822-daemon-memory-counts-the-source-maps-parsed.yaml',
  'scripts/coverage-batches.mjs',
  'scripts/coverage-merge-ratchet.mjs',
  'scripts/diff-coverage-local.mjs',
  'scripts/test-with-retry.mjs',
  'src/lib/ci-parity.ts',
  'src/lib/source-map-count.ts',
  'test/a-define-import-meta-coverage-record-names-its-commonjs-cause.test.ts',
  'test/a-failing-file-is-the-one-its-own-tap-block-names.test.ts',
  'test/a-file-loaded-by-both-tsx-loaders-keeps-its-coverage.test.ts',
  'test/a-line-any-process-ran-keeps-its-hits-through-the-coverage-merge.test.ts',
  'test/a-precheck-child-loads-each-source-file-once.test.ts',
  'test/a-spawned-child-credits-the-test-that-spawned-it.test.ts',
  'test/ci-sharding.test.ts',
  'test/ci/coverage/a-coverage-merge-splits-its-shards-by-file.test.ts',
  'test/ci/coverage/a-coverage-shard-makes-its-line-report-from-packed-data.test.ts',
  'test/ci/coverage/a-coverage-shard-packs-its-reports-on-every-core.test.ts',
  'test/ci/coverage/a-line-above-a-class-is-covered-only-if-a-process-ran-it.test.ts',
  'test/ci/coverage/a-source-map-many-processes-report-is-decoded-once.test.ts',
  'test/ci/coverage/nightly-artifact-chunks.test.ts',
  'test/ci/coverage/packing-coverage-reports-searches-bytes.test.ts',
  'test/ci/suites/node-internals-run-only-on-the-pinned-node.test.ts',
  'test/ci/suites/the-coverage-repair-child-runs-without-concurrent-compilation.test.ts',
  'test/ci/the-nightly-coverage-merge-reads-premapped-shards.test.ts',
  'test/daemon-memory-counts-the-source-maps-parsed.test.ts',
  'test/each-test-files-executed-source-blocks-select-in-shadow.test.ts',
  'test/infra/a-deleted-fixture-trees-source-map-never-costs-the-run-its-lcov.test.ts',
  'test/main-builds-the-test-impact-map-the-shadow-arm-reads.test.ts',
  'test/main-health-observes-the-rule-suites.test.ts',
  'test/memory/a-worker-spawn-names-its-site-without-source-maps.test.ts',
  'test/merge-lcov.test.ts',
  'test/node-24-runtime-compatibility.test.ts',
  'test/the-coverage-entry-shards-the-way-ci-does.test.ts',
  'test/the-coverage-lane-critical-path-is-its-slowest-shard-plus-a-serial-merge.test.ts',
  'test/the-sync-spawn-meter-names-its-caller-without-source-maps.test.ts',
];

function assertReviewedReferences(files: string[]) {
  assert.deepEqual(files.toSorted(), internalReferences.toSorted(),
    'internal API reference inventory changed: prove the new caller uses the .nvmrc guard before enrolling it');
}

test('W1-T14119 criterion 3: census lists every tracked internal reference and refuses new unreviewed callers', (t) => {
  const files = execFileSync('git', ['grep', '-a', '-l', '-z', '-F',
    '-e', 'internal/test_runner/', '-e', '--expose-internals', '--'], {
    cwd: REPO_ROOT, encoding: 'utf8',
  }).split('\0').filter(Boolean);
  assert.ok(files.includes('scripts/test-with-retry.mjs'), 'positive control: census sees the rebuild loader');
  for (const file of files) t.diagnostic(file);
  assertReviewedReferences(files);
  // A human can add either spelling in any tracked file. Both must require guard review.
  for (const spelling of ['internal/test_runner/', '--expose-internals']) {
    assert.throws(() => assertReviewedReferences([...files, `new-caller-${spelling}.mjs`]),
      /prove the new caller uses the .nvmrc guard/);
  }
  for (const file of ['scripts/test-with-retry.mjs', 'scripts/coverage-merge-ratchet.mjs',
    'test/merge-lcov.test.ts', 'test/node-24-runtime-compatibility.test.ts']) {
    const source = readFileSync(join(REPO_ROOT, file), 'utf8');
    const loader = /(?:require|createRequire\(import\.meta\.url\))\(['"]internal\/test_runner\/coverage['"]\)/.exec(source);
    assert.ok(loader, `${file}: direct loader must be visible to the census`);
    const guard = source.lastIndexOf('assertPinnedNodeVersion();', loader.index);
    assert.ok(guard >= 0, `${file}: pinned-version guard must precede the coverage loader`);
  }
});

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

test('W1-T14119: the rebuild entry reports the pinned-version failure in process', async (t) => {
  const { dir } = ownedFixtureDir(t, 'w1-t14119-entry-');
  const errors: string[] = [];
  t.mock.method(console, 'error', (message: string) => errors.push(message));
  const originalVersion = Object.getOwnPropertyDescriptor(process, 'version')!;
  Object.defineProperty(process, 'version', { value: `v${mismatch}` });
  try {
    assert.equal(await main(['--rebuild-coverage', dir]), 1);
    assert.deepEqual(errors, [
      `test-with-retry: coverage rebuild failed: raw coverage merge requires the repository-pinned Node ${pin}; running ${mismatch}`,
    ]);
    assert.deepEqual(readdirSync(dir), [], 'a rejected rebuild writes no coverage output');
  } finally {
    Object.defineProperty(process, 'version', originalVersion);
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
