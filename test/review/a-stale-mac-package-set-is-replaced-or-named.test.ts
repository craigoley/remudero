import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { materializeDependencySeed } from '#src/lib/dependency-seeds.js';
import { REPO_ROOT } from '#test/helpers/repo-root.js';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rmd-stale-mac-')));
  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
  t.after(() => {
    function writable(path: string) {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) return;
      chmodSync(path, st.mode | 0o700);
      if (st.isDirectory()) for (const name of readdirSync(path)) writable(join(path, name));
    }
    writable(root); rmSync(root, { recursive: true, force: true });
  });
  const lock = (version: string) => writeFileSync(join(checkout, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'fixture' }, 'node_modules/dep': { version } } }));
  writeFileSync(join(checkout, 'package.json'), '{"name":"fixture","dependencies":{"dep":"*"}}');
  lock('1.0.0');
  const options = { root: join(root, 'store'), npmVersion: 'fixture', env: {}, proof: true,
    runInstall(stage: string) {
      const version = JSON.parse(readFileSync(join(stage, 'package-lock.json'), 'utf8')).packages['node_modules/dep'].version;
      mkdirSync(join(stage, 'node_modules/dep'), { recursive: true });
      writeFileSync(join(stage, 'node_modules/dep/package.json'), JSON.stringify({ name: 'dep', version }));
    } };
  return { root, checkout, lock, options };
}

// Linux exercises the Darwin policy with a file copy standing in for Apple's clonefile-backed cp.
function macCopies(t: TestContext) {
  const original = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (file: string, args: string[], ...rest: unknown[]) => {
    if (file === '/bin/cp' && args[0] === '-cRP') { cpSync(args[1], args[2], { recursive: true, verbatimSymlinks: true }); return Buffer.alloc(0); }
    return Reflect.apply(original, childProcess, [file, args, ...rest]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

function oldSet(t: TestContext, platform: 'darwin' | 'linux' = 'darwin') {
  const f = fixture(t);
  const options = { ...f.options, platform };
  const first = materializeDependencySeed(f.checkout, options);
  assert.equal(first.status, 'materialized');
  if (first.status !== 'materialized') throw Error('positive seed control required');
  // Pre-seal provisioners left payload directories writable, including workspace packages.
  chmodSync(join(first.seed, 'node_modules'), 0o755);
  f.lock('2.0.0');
  return { ...f, options, first };
}

test('W1-T18441 criterion 1: an old set that fails the seal check no longer keeps a Mac checkout stale', t => {
  macCopies(t);
  const f = oldSet(t);
  const result = materializeDependencySeed(f.checkout, f.options);
  assert.equal(result.status, 'materialized');
  assert.ok('replaced' in result && result.replaced);
  assert.equal(JSON.parse(readFileSync(join(f.checkout, 'node_modules/dep/package.json'), 'utf8')).version, '2.0.0');
  assert.equal(lstatSync(join(f.first.seed, 'node_modules')).mode & 0o200, 0o200, 'old seed is retained unchanged');
  // New generations still undergo the complete seal check.
  const other = join(f.root, 'other'); mkdirSync(other);
  for (const name of ['package.json', 'package-lock.json']) cpSync(join(f.checkout, name), join(other, name));
  if (result.status !== 'materialized') throw Error('new generation required');
  chmodSync(join(result.seed, 'node_modules'), 0o755);
  assert.throws(() => materializeDependencySeed(other, f.options), /immutable/);
});

function hookFixture(t: TestContext) {
  const f = fixture(t), bin = join(f.root, 'bin'); mkdirSync(bin);
  const executable = (name: string, body: string) => { const path = join(bin, name); writeFileSync(path, '#!/bin/sh\n' + body, { mode: 0o755 }); return path; };
  executable('uname', 'echo Darwin\n');
  executable('git', 'case "$1" in diff) echo package-lock.json;; rev-parse) pwd -P;; esac\n');
  mkdirSync(join(f.checkout, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(f.checkout, 'node_modules/.rmd-dependency-seed.json'), JSON.stringify({ checkout: f.checkout }));
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, NODE_V8_COVERAGE: '' };
  return { ...f, bin, executable, env };
}

test('W1-T18441 criterion 2: a refused replacement says the old packages are still there', t => {
  const f = hookFixture(t);
  f.executable('remudero-dependencies', `echo '{"kind":"generation_refused","reason":"generation payload is not immutable","recovery":"fresh store"}' >&2\nexit 1\n`);
  const run = () => spawnSync('bash', [join(REPO_ROOT, 'hooks/post-merge')], { cwd: f.checkout, env: f.env, encoding: 'utf8' });
  const refused = run(); assert.equal(refused.status, 0);
  const last = refused.stderr.trim().split('\n').at(-1)!;
  assert.match(last, /old packages are still in place/);
  assert.match(last, /generation payload is not immutable/);
  assert.ok(last.includes(`${join(f.bin, 'remudero-dependencies')} prime "${f.checkout}"`));
  f.executable('remudero-dependencies', `echo '{"status":"materialized","replaced":true}'\n`);
  assert.equal(run().stderr.trim().split('\n').at(-1), 'post-merge: packages replaced for package-lock.json.');
  f.executable('remudero-dependencies', 'echo "dependency-seeds: install failed" >&2\nexit 1\n');
  assert.match(run().stderr, /old packages are still in place: dependency-seeds: install failed/);
});

test('W1-T18441 criterion 3: a push names packages that are behind the lock file', t => {
  const f = hookFixture(t);
  f.lock('2.0.0');
  writeFileSync(join(f.checkout, 'node_modules/dep/package.json'), '{"name":"dep","version":"1.0.0"}');
  const gate = join(f.root, 'gate'); mkdirSync(join(gate, 'hooks'), { recursive: true });
  mkdirSync(join(gate, 'scripts/lib'), { recursive: true });
  cpSync(join(REPO_ROOT, 'hooks/pre-push'), join(gate, 'hooks/pre-push'));
  cpSync(join(REPO_ROOT, 'scripts/lib/author-dependency-provenance.mjs'), join(gate, 'scripts/lib/author-dependency-provenance.mjs'));
  writeFileSync(join(gate, 'scripts/worker-branch-shape.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(f.root, 'check-started'))}, 'started');`);
  const result = spawnSync('sh', [join(gate, 'hooks/pre-push')], { cwd: f.checkout, env: { ...f.env, RMD_PREPUSH_GATES: '1' }, input: '', encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /packages are behind package-lock.json: installed package version differs: node_modules\/dep/);
  assert.match(result.stderr, /Remedy: .*remudero-dependencies prime/);
  assert.equal(existsSync(join(f.root, 'check-started')), false);
  assert.doesNotMatch(result.stderr, /skipped|no tsx loader/);
  writeFileSync(join(f.checkout, 'node_modules/dep/package.json'), '{"name":"dep","version":"2.0.0"}');
  spawnSync('sh', [join(gate, 'hooks/pre-push')], { cwd: f.checkout, env: { ...f.env, RMD_PREPUSH_GATES: '1' }, input: '', encoding: 'utf8' });
  assert.equal(existsSync(join(f.root, 'check-started')), true, 'positive control: matching packages reach the checks');
});

test("W1-T18441 criterion 4: invariant:borrowed-installs-untouched — only this checkout's own Mac clone is replaced", t => {
  macCopies(t);
  for (const layout of ['foreign', 'symlink', 'real', 'linux'] as const) {
    const f = oldSet(t, layout === 'linux' ? 'linux' : 'darwin');
    const modules = join(f.checkout, 'node_modules');
    if (layout === 'foreign') {
      const path = join(modules, '.rmd-dependency-seed.json'), marker = JSON.parse(readFileSync(path, 'utf8'));
      marker.checkout = join(f.root, 'original-owner'); writeFileSync(path, JSON.stringify(marker));
    } else if (layout === 'real') rmSync(join(modules, '.rmd-dependency-seed.json'));
    else if (layout === 'symlink') {
      const borrowed = join(f.root, 'borrowed'); cpSync(modules, borrowed, { recursive: true });
      rmSync(modules, { recursive: true }); symlinkSync(borrowed, modules);
    }
    const before = readFileSync(join(modules, 'dep/package.json'), 'utf8');
    assert.throws(() => materializeDependencySeed(f.checkout, f.options), layout === 'linux' ? /immutable/ : /version mismatch|identity mismatch/);
    assert.equal(readFileSync(join(modules, 'dep/package.json'), 'utf8'), before, layout);
    if (layout === 'symlink') assert.ok(lstatSync(modules).isSymbolicLink());
  }
});
