import assert from 'node:assert/strict';
import fs, {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, realpathSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const subject = '#scripts/lib/author-low-footprint.mjs';
type AuthorModule = {authorPublicationIdentity: Function; authorCommitTrailers: Function; authorEnvironment: Function; completeTestResult: Function;
  main: (argv: string[], deps: object) => number};
type CaptureStep = (file: string, args: string[], opts: object) => object;
async function loadAuthor() {
  const authorPath = '#scripts/preflight-author.mjs';
  return await import(authorPath) as AuthorModule;
}
async function loadCapture() {
  const capturePath = '#scripts/lib/author-step-capture.mjs';
  return (await import(capturePath) as {captureStepSync: CaptureStep}).captureStepSync;
}
const {lowFootprintOptions, lowFootprintSandbox, nativeAuthorCommand, runLowFootprintAuthor} = await import(subject) as {
  lowFootprintOptions: (args: string[]) => {scratchBytes: number; minimumFreeBytes: number; files: string[]};
  lowFootprintSandbox: (path: string) => string;
  nativeAuthorCommand: (file: string, args: string[], options?: object) => string;
  runLowFootprintAuthor: (args: string[], options: object) => Promise<number>;
};
const args = ['--low-footprint', '--scratch-mib', '32', '--timeout-ms', '30000',
  '--head-ref', 'run-unfiled-1234567890123', '--test', 'test/a.test.ts'];

test('low-footprint author requires explicit bounded inputs and never discovers a full suite', () => {
  const r = lowFootprintOptions(args);
  assert.equal(r.scratchBytes, 32 * 1024 ** 2);
  assert.equal(r.minimumFreeBytes, 2 * r.scratchBytes + 100 * 1024 ** 2);
  assert.deepEqual(r.files, ['test/a.test.ts']);
  for (const flag of ['--scratch-mib', '--timeout-ms', '--head-ref', '--test']) {
    const i = args.indexOf(flag);
    assert.throws(() => lowFootprintOptions(args.filter((_, n) => n !== i && n !== i + 1)));
  }
  for (const invalid of ['0', '-1', '0.5', 'NaN', 'Infinity', '999999999999999999999'])
    assert.throws(() => lowFootprintOptions(args.map((a, i) => i === 2 ? invalid : a)));
  for (const invalid of ['test/*.test.ts', 'test/../other.test.ts', '/tmp/a.test.ts', 'test/a.test.ts\n'])
    assert.throws(() => lowFootprintOptions([...args.slice(0, -1), invalid]));
  assert.throws(() => lowFootprintOptions([...args, '--test', 'test/a.test.ts']));
  for (const flag of ['--coverage', '--full-suite', '--runtime-profile'])
    assert.throws(() => lowFootprintOptions([...args, flag]));
});

test('low-footprint author confines writes and refuses dependency payloads and networking', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rmd-low-policy-'));
  t.after(() => rmSync(dir, {recursive: true}));
  const policy = lowFootprintSandbox(dir);
  assert.ok(policy.includes('(deny file-write*)'));
  assert.ok(policy.includes('(deny network*)'));
  assert.ok(policy.includes('(require-not (regex #"/node_modules/"))'));
  assert.ok(policy.includes(JSON.stringify(realpathSync(dir))));
});

test('low-footprint command default observes real success, nonzero, spawn failure and timeout', () => {
  assert.equal(nativeAuthorCommand(process.execPath, ['-e', 'process.stdout.write("native-control")']), 'native-control');
  assert.throws(() => nativeAuthorCommand(process.execPath, ['-e', 'process.exit(7)']), /command failed/);
  assert.throws(() => nativeAuthorCommand('/rmd-no-such-author-command', []), /command failed/);
  assert.throws(() => nativeAuthorCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {timeout: 100}), /command failed/);
});

test('low-footprint unsupported hosts refuse rather than weakening the ordinary author path', async () => {
  assert.equal(await runLowFootprintAuthor(args, {platform: 'linux'}), 3);
});

test('low-footprint CLI selects the scoped path before the ordinary capacity guard', () => {
  const output = nativeAuthorCommand(process.execPath, ['--import', 'tsx',
    fileURLToPath(import.meta.resolve('#scripts/preflight-author.mjs')), '--low-footprint', '--help']);
  assert.ok(output.includes('explicitly scoped local tests'));
  assert.ok(output.includes('NOT full author assurance'));
});

test('low-footprint scratch rejects invalid capacities before any native command', async () => {
  const {createBoundedAuthorScratch} = await import(subject) as {createBoundedAuthorScratch: (n: number) => unknown};
  for (const n of [0, -1, 1, NaN, Infinity, Number.MAX_SAFE_INTEGER])
    assert.throws(() => createBoundedAuthorScratch(n), /invalid bounded scratch/);
});

test('low-footprint explicit reserve preserves native pressure and the default heavyweight reserve', async () => {
  const admission = '#scripts/lib/mac-author-admission.mjs';
  const {readMacAuthorAdmission, MAC_AUTHOR_FREE_RESERVE_BYTES} = await import(admission) as {
    MAC_AUTHOR_FREE_RESERVE_BYTES: number;
    readMacAuthorAdmission: (root: string, options: object) => {state: string; minimumFreeBytes: number; reasons: string[]};
  };
  const deps = {platform: 'darwin', scratch: '/s', statfs: () => ({bavail: 7 * 1024 ** 3, bsize: 1}),
    spawn: () => ({status: 0, stdout: '1'})};
  const required = lowFootprintOptions(args).minimumFreeBytes;
  assert.equal(readMacAuthorAdmission('/w', deps).state, 'not-run');
  assert.equal(readMacAuthorAdmission('/w', deps).minimumFreeBytes, MAC_AUTHOR_FREE_RESERVE_BYTES);
  assert.equal(readMacAuthorAdmission('/w', {...deps, minimumFreeBytes: required}).state, 'admitted');
  assert.equal(readMacAuthorAdmission('/w', {...deps, minimumFreeBytes: required,
    spawn: () => ({status: 0, stdout: '2'})}).state, 'not-run');
  const low = readMacAuthorAdmission('/w', {...deps, minimumFreeBytes: required,
    statfs: () => ({bavail: required - 1, bsize: 1})});
  assert.equal(low.state, 'not-run'); assert.ok(low.reasons.includes('workspaceFreeBytes:below-bounded-job-reserve'));
  for (const invalid of [0, -1, Infinity, NaN])
    assert.throws(() => readMacAuthorAdmission('/w', {...deps, minimumFreeBytes: invalid}));
});

test('low-footprint image qualification refuses missing, oversized and unmounted artifacts and retains failed detach', async t => {
  const {createBoundedAuthorScratch} = await import(subject) as {
    createBoundedAuthorScratch: (bytes: number, opts: {parent: string; command: Function}) => {release: () => void};
  };
  const parent = mkdtempSync(join(tmpdir(), 'rmd-lf-errors-'));
  t.after(() => rmSync(parent, {recursive: true}));
  const bytes = 64 * 1024 ** 2;
  assert.throws(() => createBoundedAuthorScratch(bytes, {parent, command: () => {throw new Error('create refused');}}), /create refused/);
  assert.deepEqual(readdirSync(parent), []);
  for (const kind of ['missing', 'oversized', 'unmounted', 'attach-failed']) {
    const command = (_file: string, args: string[]) => {
      if (args[0] === 'create' && kind !== 'missing') {
        writeFileSync(args.at(-1)!, '');
        if (kind === 'oversized') fs.truncateSync(args.at(-1)!, bytes * 2);
      }
      if (args[0] === 'attach' && kind === 'attach-failed') throw new Error('attach refused');
      if (args[0] === 'detach') throw new Error('detach refused');
      return '';
    };
    assert.throws(() => createBoundedAuthorScratch(bytes, {parent, command}),
      kind === 'oversized' ? /backing-file budget/ : kind === 'missing' ? /ENOENT/ : /scratch retained/);
  }
});

test('low-footprint modeled image lifecycle verifies capacity and identity before cleanup', async t => {
  const {createBoundedAuthorScratch} = await import(subject) as {
    createBoundedAuthorScratch: (bytes: number, opts: object) => {dir: string; release: () => void};
  };
  const parent = mkdtempSync(join(tmpdir(), 'rmd-lf-modeled-'));
  t.after(() => rmSync(parent, {recursive: true}));
  const stat = fs.lstatSync, statfs = fs.statfsSync;
  t.mock.method(fs, 'lstatSync', (path: fs.PathLike, opts?: object) => {
    const r = stat(path, opts);
    return String(path).endsWith('/v') ? new Proxy(r, {get: (target, key) => key === 'dev' ? target.dev + 1 : Reflect.get(target, key)}) : r;
  });
  t.mock.method(fs, 'statfsSync', (path: fs.PathLike) => String(path).endsWith('/v')
    ? {blocks: 32, bsize: 4096} : statfs(path));
  syncBuiltinESMExports();
  t.after(() => {t.mock.restoreAll(); syncBuiltinESMExports();});
  const scratch = createBoundedAuthorScratch(64 * 1024 ** 2, {parent,
    command: (_file: string, args: string[]) => {if (args[0] === 'create') writeFileSync(args.at(-1)!, ''); return '';}});
  scratch.release();
  assert.equal(existsSync(scratch.dir), false);
});

test('low-footprint portable workflow keeps native test failures and incomplete output refused', async t => {
  const {makeRuntimeFixture} = await import('#test/helpers/native-runtime-fixture.js');
  const author = await loadAuthor();
  const captureStepSync = await loadCapture() as (file: string, args: string[], opts: object) => {stdout: string};
  for (const kind of ['pass', 'fail', 'incomplete', 'skipped', 'changed', 'cleanup-failed', 'capture-threw']) {
    const f = makeRuntimeFixture(kind === 'fail'); t.after(() => f.cleanup());
    const volume = mkdtempSync(join(tmpdir(), 'rmd-lf-portable-'));
    t.after(() => rmSync(volume, {recursive: true, force: true}));
    const command = (file: string, argv: string[], opts?: object) => {
      if (file === '/usr/bin/sandbox-exec') {writeFileSync(argv[5]!, 'control'); return '';}
      return nativeAuthorCommand(file, argv, opts);
    };
    const status = await runLowFootprintAuthor([...args.slice(0, -1), kind === 'fail' ? 'test/b.test.ts' : 'test/a.test.ts'], {
      root: f.dir, platform: 'darwin', ...author, publicationIdentity: author.authorPublicationIdentity, commitTrailers: author.authorCommitTrailers,
      command, admit: () => ({state: 'admitted', fixtureOnly: true}),
      makeScratch: () => ({dir: volume, volume, imageBytes: 0, writableCapacityBytes: 32 * 1024 ** 2,
        release: () => {if (kind === 'cleanup-failed') throw new Error('fixture detach refused'); rmSync(volume, {recursive: true});}}),
      capture: (_file: string, argv: string[], opts: object) => {
        assert.ok(argv.includes('--max-old-space-size=512'));
        assert.equal((opts as {env: {NODE_OPTIONS: string}}).env.NODE_OPTIONS, '--max-old-space-size=512');
        if (kind === 'capture-threw') throw new Error('fixture capture unavailable');
        const result = captureStepSync(argv[2]!, argv.slice(3), opts);
        if (kind === 'changed') {
          writeFileSync(join(f.dir, 'src/changed.ts'), 'export const changed = true;\n');
          f.git('add', 'src/changed.ts'); f.git('commit', '-m', 'test: changed during validation');
        }
        return kind === 'incomplete' ? {...result, outputComplete: false} :
          kind === 'skipped' ? {...result, stdout: result.stdout.replace('# skipped 0', '# skipped 1')} : result;
      },
    });
    assert.equal(status, kind === 'pass' ? 0 : 3);
    const dirs = readdirSync(join(f.dir, 'coverage')).filter(name => name.startsWith('author-low-footprint-'));
    const receipt = JSON.parse(readFileSync(join(f.dir, 'coverage', dirs[0]!, 'receipt.json'), 'utf8'));
    assert.equal(receipt.verdict, kind === 'pass' ? 'scoped-pass' : 'refused');
    assert.equal(receipt.fullAuthorValidation, 'not-run');
    assert.equal(receipt.cleanup, kind === 'cleanup-failed' ? 'retained' :
      kind === 'capture-threw' ? 'retained-unproven-child-closure' : 'closed-and-removed');
  }
});

test('low-footprint author never uses an unslotted fallback after capacity refusal', async t => {
  const {makeRuntimeFixture} = await import('#test/helpers/native-runtime-fixture.js');
  const f = makeRuntimeFixture(); t.after(() => f.cleanup());
  const author = await loadAuthor();
  let images = 0, released = 0;
  assert.equal(await runLowFootprintAuthor(args, {root: f.dir, platform: 'darwin', ...author,
    publicationIdentity: author.authorPublicationIdentity, commitTrailers: author.authorCommitTrailers,
    admit: () => ({state: 'admitted'}),
    acquire: () => ({outcome: 'wait_bound_exceeded', note: 'fixture occupied', release: () => {released++;}}),
    makeScratch: () => {images++; throw new Error('must never start');},
  }), 3);
  assert.equal(images, 0); assert.equal(released, 1);
  assert.equal(existsSync(join(f.dir, 'coverage')), false);
});

type Verdict = {state: string; message: string};
async function driveTrailerGate(t: {after: (fn: () => void) => void},
  deps: {publication?: Verdict & {headSha?: string; baseSha?: string}; trailers?: unknown}, withJudge = true) {
  const {makeRuntimeFixture} = await import('#test/helpers/native-runtime-fixture.js');
  const f = makeRuntimeFixture(); t.after(() => f.cleanup());
  const author = await loadAuthor();
  const calls: string[] = [], seen: object[] = [];
  const volume = mkdtempSync(join(tmpdir(), 'rmd-lf-trailers-'));
  t.after(() => rmSync(volume, {recursive: true, force: true}));
  const reports: string[] = [];
  const log = console.log; console.log = (value: string) => {reports.push(value);};
  let status: number;
  try {
    status = await runLowFootprintAuthor(args, {root: f.dir, platform: 'darwin', ...author,
      publicationIdentity: (input: object, git: unknown) => {
        calls.push('publication');
        return deps.publication ?? author.authorPublicationIdentity(input, git);
      },
      ...(withJudge ? {commitTrailers: (input: object, git: unknown) => {
        calls.push('trailers'); seen.push(input, {git: typeof git});
        if (deps.trailers instanceof Error) throw deps.trailers;
        return deps.trailers;
      }} : {}),
      command: (file: string, argv: string[], opts?: object) => {
        if (file === '/usr/bin/sandbox-exec') {writeFileSync(argv[5]!, 'control'); return '';}
        return nativeAuthorCommand(file, argv, opts);
      },
      admit: () => {calls.push('admit'); return {state: 'admitted', fixtureOnly: true};},
      acquire: () => {calls.push('slot'); return {outcome: 'wait_bound_exceeded', note: 'fixture stop', release: () => {}};},
      makeScratch: () => {calls.push('scratch'); throw new Error('must never start');},
      capture: () => {calls.push('capture'); throw new Error('must never start');},
    });
  } finally { console.log = log; }
  return {status, calls, seen, receipt: JSON.parse(reports.at(-1)!), root: f.dir};
}

test('W1-T16439 criterion 1: low-footprint judges commit trailers only after publication identity is admitted', async t => {
  const refused = await driveTrailerGate(t, {publication: {state: 'refused', message: 'identity refused'},
    trailers: {state: 'passed', message: 'ok'}});
  assert.equal(refused.status, 3);
  assert.deepEqual(refused.calls, ['publication']);
  assert.equal(refused.receipt.commitTrailers, undefined);
  const admitted = await driveTrailerGate(t, {trailers: {state: 'passed', message: 'ok'}});
  assert.equal(admitted.calls.slice(0, 2).join(), 'publication,trailers');
  assert.deepEqual(admitted.seen[0], {root: admitted.root, headSha: admitted.receipt.headSha, baseSha: admitted.receipt.baseSha});
});

test('W1-T16439 criterion 2: low-footprint takes its commit-trailer verdict from the injected judge unchanged', async t => {
  const verdict = {state: 'refused', defect: 'fixture-defect', message: 'fixture-defect: exactly this text'};
  const run = await driveTrailerGate(t, {trailers: verdict});
  assert.deepEqual(run.receipt.commitTrailers, verdict);
  assert.equal(run.receipt.verdict, 'refused');
  assert.match(run.receipt.error, /exactly this text/);
});

test('W1-T16439 criterion 3: low-footprint still reaches scoped-pass when publication identity and commit trailers both pass', async t => {
  const {makeRuntimeFixture} = await import('#test/helpers/native-runtime-fixture.js');
  const f = makeRuntimeFixture(); t.after(() => f.cleanup());
  const author = await loadAuthor();
  const captureStepSync = await loadCapture();
  const volume = mkdtempSync(join(tmpdir(), 'rmd-lf-trailer-pass-'));
  t.after(() => rmSync(volume, {recursive: true, force: true}));
  const passed = {state: 'passed', message: 'fixture trailers ok'};
  const log = console.log; console.log = () => {};
  let status: number;
  try {
    status = await runLowFootprintAuthor(args, {root: f.dir, platform: 'darwin', ...author,
      publicationIdentity: author.authorPublicationIdentity, commitTrailers: () => passed,
      command: (file: string, argv: string[], opts?: object) => {
        if (file === '/usr/bin/sandbox-exec') {writeFileSync(argv[5]!, 'control'); return '';}
        return nativeAuthorCommand(file, argv, opts);
      },
      admit: () => ({state: 'admitted', fixtureOnly: true}),
      makeScratch: () => ({dir: volume, volume, imageBytes: 0, writableCapacityBytes: 32 * 1024 ** 2,
        release: () => rmSync(volume, {recursive: true})}),
      capture: (_file: string, argv: string[], opts: object) =>
        captureStepSync(argv[2]!, argv.slice(3), opts),
    });
  } finally { console.log = log; }
  assert.equal(status, 0);
  const dirs = readdirSync(join(f.dir, 'coverage')).filter(name => name.startsWith('author-low-footprint-'));
  const receipt = JSON.parse(readFileSync(join(f.dir, 'coverage', dirs[0]!, 'receipt.json'), 'utf8'));
  assert.equal(receipt.verdict, 'scoped-pass');
  assert.deepEqual(receipt.commitTrailers, passed);
  assert.equal(receipt.publicationIdentity.state, 'passed');
});

test('W1-T16439 criterion 4: low-footprint refuses a refused commit-trailer judgment before any scratch image or test slot', async t => {
  const run = await driveTrailerGate(t, {trailers: {state: 'refused', defect: 'd', message: 'd: refused'}});
  assert.equal(run.status, 3);
  assert.deepEqual(run.calls, ['publication', 'trailers']);
  assert.equal(existsSync(join(run.root, 'coverage')), false);
});

test('W1-T16439 criterion 5: low-footprint refuses an unreadable commit-trailer judgment instead of passing it', async t => {
  for (const trailers of [{state: 'unreadable', message: 'commit trailers NOT judged: unreadable'},
    new Error('range read exploded'), undefined, {state: 'nonsense', message: 'x'}]) {
    const run = await driveTrailerGate(t, {trailers});
    assert.equal(run.status, 3);
    assert.equal(run.receipt.verdict, 'refused');
    assert.deepEqual(run.calls, ['publication', 'trailers']);
    assert.equal(typeof run.receipt.error, 'string');
  }
});

test('W1-T16439 criterion 6: low-footprint refuses to run without a commit-trailer judge', async t => {
  const run = await driveTrailerGate(t, {trailers: {state: 'passed', message: 'ok'}}, false);
  assert.equal(run.status, 3);
  assert.deepEqual(run.calls, ['publication']);
  assert.match(run.receipt.error, /no commit-trailer judge/);
});

test('W1-T19959 criterion 1: low-footprint refuses an unjudged or refused commit-trailer result before test work starts', async t => {
  for (const trailers of [undefined, {state: 'refused', message: 'trailer refused'}]) {
    const run = await driveTrailerGate(t, {trailers});
    assert.equal(run.status, 3);
    assert.equal(run.receipt.publicationIdentity.state, 'passed');
    assert.equal(run.receipt.verdict, 'refused');
    assert.match(run.receipt.error, /commit trailers (unjudged|refused)/);
    assert.deepEqual(run.calls, ['publication', 'trailers']);
    assert.equal(existsSync(join(run.root, 'coverage')), false);
  }
});

test('W1-T19959 criterion 2: low-footprint judge receives the admitted publication identity and its verdict controls the run', async t => {
  // Distinct sentinel SHAs show which object supplies the range. The real admission
  // function returns the same SHAs it receives from Git.
  const headSha = '1'.repeat(40), baseSha = '2'.repeat(40);
  const publication = {state: 'passed', message: 'admitted range', headSha, baseSha};
  for (const state of ['passed', 'refused']) {
    const trailers = {state, message: `trailer judgment: ${state}`};
    const run = await driveTrailerGate(t, {publication, trailers});
    assert.deepEqual(run.seen, [{root: run.root, headSha, baseSha}, {git: 'function'}]);
    assert.deepEqual(run.receipt.commitTrailers, trailers);
    assert.deepEqual(run.calls, state === 'passed' ? ['publication', 'trailers', 'admit', 'slot'] : ['publication', 'trailers']);
  }
});

test('W1-T19959 criterion 3: full-author path retains its existing validation flow', async t => {
  const {makeRuntimeFixture} = await import('#test/helpers/native-runtime-fixture.js');
  const f = makeRuntimeFixture(); t.after(() => f.cleanup());
  const author = await loadAuthor();
  let selections = 0;
  const status = author.main(['--dry-run'], {root: f.dir, select: () => {
    selections++;
    return {fullRun: false, suites: ['test/a.test.ts'], reasons: ['ordinary author fixture']};
  }});
  const receipt = JSON.parse(readFileSync(join(f.dir, 'coverage/preflight-author.json'), 'utf8'));
  assert.equal(status, 0);
  assert.equal(selections, 1);
  assert.equal(receipt.publicationIdentity.state, 'unknown-target');
  assert.equal(receipt.commitTrailers.state, 'passed');
  assert.equal(receipt.verdict, 'not-run');
  assert.deepEqual(receipt.steps, []);
});
