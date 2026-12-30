import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

// @ts-ignore the executable .mjs module has no declaration file.
import { main } from '#scripts/preflight-author.mjs';
import { realWriteAtomicIo, type WriteAtomicIo } from '#src/lib/fs-race-safe.js';
import { RMD_TMP_PREFIX } from '#src/lib/tmp.js';

const memory = 32 * 1024 ** 3;
const defaultSummary = 'coverage/preflight-author.json';
const child = (status = 0, stdout = '') => ({ status, stdout, stderr: '', signal: null });

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}author-receipts-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'node_modules/fixture'), { recursive: true });
  mkdirSync(join(root, 'node_modules/.bin'));
  writeFileSync(join(root, '.nvmrc'), process.versions.node);
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3, packages: { 'node_modules/fixture': { version: '1.0.0' } },
  }));
  writeFileSync(join(root, 'node_modules/fixture/package.json'), '{"version":"1.0.0"}');
  for (const tool of ['tsx', 'tsc', 'commitlint']) writeFileSync(join(root, 'node_modules/.bin', tool), 'fixture');
  return root;
}

function run(root: string, name: string, onStatic: (path: string) => void, receiptIo?: WriteAtomicIo) {
  return main([], {
    root, receiptIo,
    select: () => ({ fullRun: false, planOnly: true, suites: [], reasons: ['fixture'] }),
    spawn: (file: string, args: string[]) => {
      if (file === 'git') {
        if (args[0] === 'config') return child(1);
        if (args[0] === 'diff') return child(0, 'src/leaf.ts\0');
        switch (args.join(' ')) {
          case 'rev-parse --is-inside-work-tree': return child(0, 'true\n');
          case 'rev-parse --is-shallow-repository': return child(0, 'false\n');
          case 'rev-parse HEAD': return child(0, 'a'.repeat(40) + '\n');
          case 'rev-parse origin/main': return child(0, 'b'.repeat(40) + '\n');
          default: return child();
        }
      }
      const option = args.indexOf('--summary-file');
      if (option === -1) return child();
      const path = args[option + 1]!;
      writeFileSync(path, JSON.stringify({ ok: true, steps: [{ name, ok: true }] }));
      onStatic(path);
      return child();
    },
    host: () => ({ cores: 4, load1: 0, headroomBytes: memory }),
    testSlot: { dir: join(root, name), memoryHeadroom: () => memory, log() {} },
    enqueueTestSlot: () => ({ setPrice() {}, cancel() {}, admit() { assert.fail('unexpected suite admission'); } }),
  });
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

test('test/ci/two-author-preflights-in-one-checkout-keep-their-own-receipts.test.ts', (t) => {
  const root = fixture(t);
  const shared = join(root, defaultSummary);
  let firstPath = '';
  let secondPath = '';
  let interim;
  let secondExit;
  const firstExit = run(root, 'first', (path) => {
    firstPath = path;
    secondExit = run(root, 'second', (path) => { secondPath = path; });
    interim = readJson(shared);
  });
  assert.ok(firstPath && secondPath, 'both runs reached the static stage');
  assert.notEqual(firstPath, secondPath);
  const final = readJson(shared);
  assert.ok(interim);
  for (const [receipt, path, name] of [[final, firstPath, 'first'], [interim, secondPath, 'second']] as const) {
    assert.match(receipt.diagnosticsDir ?? '', /^coverage\/rmd-author-[^/]+$/);
    assert.equal(path, join(root, receipt.diagnosticsDir, 'static-summary.json'));
    assert.equal(join(root, receipt.staticSummaryPath), path);
    assert.equal(readJson(path).steps[0].name, name);
    assert.deepEqual(receipt, readJson(join(root, receipt.diagnosticsDir, 'receipt.json')));
  }
  assert.equal(firstExit, 0);
  assert.equal(secondExit, 0);
  assert.equal(existsSync(join(root, 'coverage/preflight-author-static.json')), false);
});

test('W1-T11849 criterion c: a failed atomic rename cannot publish a shared receipt', (t) => {
  const root = fixture(t);
  const shared = join(root, defaultSummary);
  const errors = t.mock.method(console, 'error', () => {});
  const io = {
    ...realWriteAtomicIo,
    renameSync: t.mock.fn((from: string, to: string) => {
      assert.equal(to, shared);
      assert.equal(readJson(from).verdict, 'passed');
      throw new Error('injected rename failure');
    }),
  };
  assert.notEqual(run(root, 'failed-publish', () => {}, io), 0);
  assert.equal(io.renameSync.mock.callCount(), 1);
  assert.equal(existsSync(shared), false);
  assert.ok(readdirSync(join(root, 'coverage')).every((name) => name.startsWith('rmd-author-')));
  assert.match(errors.mock.calls.flatMap((call) => call.arguments).join('\n'), /coverage\/preflight-author\.json.*injected rename failure/);
});
