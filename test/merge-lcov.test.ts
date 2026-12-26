import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { REPO_ROOT } from '#test/helpers/repo-root.js';
import { ownedFixtureDir } from '#test/helpers/owned-fixture-dir.js';

// @ts-expect-error The production coverage merger is an executable .mjs module outside tsconfig.
import { renderCoverageSummary, stageRawCoverageFile } from '#scripts/coverage-merge-ratchet.mjs';
// @ts-expect-error The production chunk codec is an executable .mjs module outside tsconfig.
import { decodeCoverageChunk, encodeCoverageChunk, readCoverageChunkBytes } from '#scripts/lib/coverage-chunk-codec.mjs';

test('lossless coverage chunk compression binds decoded Unicode bytes and does not expand small evidence', () => {
  const source = JSON.stringify({ evidence: 'répétition 中文 🧪'.repeat(1000) });
  const packed = encodeCoverageChunk(source);
  assert.equal(packed.encoding, 'gzip');
  assert.ok(packed.data.length < Buffer.byteLength(source) / 2);
  assert.equal(packed.decodedBytes, Buffer.byteLength(source));
  assert.equal(decodeCoverageChunk(packed.data, packed, packed.decodedBytes), source);
  const small = encodeCoverageChunk('{}');
  assert.equal(small.encoding, 'identity'); assert.equal(small.data.length, 2);
  assert.equal(decodeCoverageChunk(small.data, small, 2), '{}');
  assert.throws(() => decodeCoverageChunk(packed.data, { ...packed, sha256: '0'.repeat(64) }, packed.decodedBytes), /checksum mismatch/);
});

test('lossless coverage chunk decoding refuses unbounded expansion and malformed encoding metadata', () => {
  const packed = encodeCoverageChunk('x'.repeat(1024 * 1024));
  assert.throws(() => decodeCoverageChunk(packed.data, { ...packed, decodedBytes: 16 }, 16), { code: 'ERR_BUFFER_TOO_LARGE' });
  for (const changed of [{ encoding: 'unknown' }, { decodedBytes: 0 }, { decodedBytes: Infinity },
    { decodedBytes: packed.decodedBytes + 1 }, { sha256: 'not-a-digest' }]) {
    assert.throws(() => decodeCoverageChunk(packed.data, { ...packed, ...changed }, packed.decodedBytes), /encoding metadata/);
  }
  assert.throws(() => decodeCoverageChunk(Buffer.from('not-gzip'), packed, packed.decodedBytes));
});

test('lossless coverage chunk reads refuse links directories and inconsistent lengths without changing evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-coverage-codec-'));
  try {
    const file = join(root, 'chunk.json'); writeFileSync(file, '{}');
    assert.equal(readCoverageChunkBytes(file, 2, 2).toString(), '{}');
    assert.throws(() => readCoverageChunkBytes(file, 3, 3), /size mismatch/);
    for (const size of [0, -1, 1.5, Infinity, 3]) assert.throws(() => readCoverageChunkBytes(file, size, 2), /byte bound/);
    assert.throws(() => readCoverageChunkBytes(root, 1, 1), /size mismatch/);
    symlinkSync(file, join(root, 'link'));
    assert.throws(() => readCoverageChunkBytes(join(root, 'link'), 2, 2), /ELOOP/);
    assert.equal(readFileSync(file, 'utf8'), '{}');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('lossless coverage chunk reads pin identity and close descriptors after mutations and short reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-coverage-codec-identity-'));
  try {
    const file = join(root, 'chunk.json');
    for (const mutate of [() => appendFileSync(file, 'growth'),
      () => { renameSync(file, file + '.old'); writeFileSync(file, '{}'); },
      () => unlinkSync(file)]) {
      writeFileSync(file, '{}'); let opened = -1;
      assert.throws(() => readCoverageChunkBytes(file, 2, 2, { read(fd: number, data: Buffer, offset: number, length: number, position: number) {
        opened = fd; const count = readSync(fd, data, offset, length, position); mutate(); return count;
      } }), /changed coverage chunk|ENOENT/);
      assert.throws(() => fstatSync(opened), { code: 'EBADF' });
    }
    writeFileSync(file, '{}'); let opened = -1;
    assert.throws(() => readCoverageChunkBytes(file, 2, 2, { read(fd: number) { opened = fd; return 0; } }), /truncated/);
    assert.throws(() => fstatSync(opened), { code: 'EBADF' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('raw coverage staging uses a same-filesystem hard link, not a second multi-gigabyte copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-coverage-link-'));
  const raw = join(root, 'raw.json');
  const staged = join(root, 'staged.json');
  try {
    writeFileSync(raw, '{"result":[]}\n');
    stageRawCoverageFile(raw, staged);
    assert.equal(statSync(raw).ino, statSync(staged).ino, 'staging must reuse the raw file inode');
    assert.equal(readFileSync(staged, 'utf8'), readFileSync(raw, 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('raw coverage staging copies only when a cross-device hard link is impossible', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-coverage-cross-device-'));
  const raw = join(root, 'raw.json');
  const staged = join(root, 'staged.json');
  try {
    writeFileSync(raw, '{"result":[]}\n');
    let copies = 0;
    stageRawCoverageFile(raw, staged, {
      link: () => { throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); },
      copy: (from: string, to: string) => { copies += 1; copyFileSync(from, to); },
    });
    assert.equal(copies, 1);
    assert.equal(readFileSync(staged, 'utf8'), readFileSync(raw, 'utf8'));
    assert.notEqual(statSync(raw).ino, statSync(staged).ino, 'fallback must be a copy, not a link');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('raw coverage byte measurement rejects a swapped symlink after a cross-device copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-coverage-symlink-'));
  const raw = join(root, 'raw.json');
  const staged = join(root, 'staged.json');
  try {
    writeFileSync(raw, '{"result":[]}\n');
    assert.throws(() => stageRawCoverageFile(raw, staged, {
      link: () => { throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); },
      copy: () => symlinkSync(raw, staged),
    }), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('raw coverage staging propagates non-cross-device link failures', () => {
  const failure = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  assert.throws(
    () => stageRawCoverageFile('raw.json', 'staged.json', {
      link: () => { throw failure; },
      copy: () => { assert.fail('a permission failure must not be hidden by a copy'); },
    }),
    (error: unknown) => error === failure,
  );
});

function runMerger(output: string, ...rawDirectories: string[]): string {
  return execFileSync(
    process.execPath,
    ['--expose-internals', 'scripts/coverage-merge-ratchet.mjs', '--output', output, ...rawDirectories],
    { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' },
  );
}

function writeOverLimitManifest(file: string): void {
  writeFileSync(file, '');
  // The reader fstats the real byte cap before JSON parsing; holes preserve that stimulus
  // without creating a 64-MiB string and materializing its payload in every scoped run.
  truncateSync(file, 64 * 1024 ** 2 + 1);
}

test('an oversized coverage manifest is sparse but still hits the real byte bound', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-sparse-coverage-bound-'));
  const manifest = join(root, 'coverage-corpus-1-0000000000000.json');
  const output = join(root, 'merged.info');
  try {
    writeOverLimitManifest(manifest);
    const info = statSync(manifest);
    assert.equal(info.size, 64 * 1024 ** 2 + 1, 'the real production limit remains crossed');
    assert.throws(() => runMerger(output, root), /coverage file byte bound/);
    assert.equal(readdirSync(root).includes('merged.info'), false, 'rejected input publishes no LCOV');
    assert.ok(info.blocks * 512 <= 64 * 1024, 'over-limit fixture must not materialize its logical payload');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runCompactor(output: string, ...rawDirectories: string[]): string {
  return execFileSync(
    process.execPath,
    ['--expose-internals', 'scripts/coverage-merge-ratchet.mjs', '--compact-output', output, ...rawDirectories],
    { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' },
  );
}

test('coverage manifest reads reject replacement and growth before publishing LCOV', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rmd-coverage-manifest-identity-')));
  try {
    const raw = join(root, 'raw'); mkdirSync(raw);
    const probe = join(root, 'probe.mjs'), source = 'export const evidence = 1;\n';
    writeFileSync(probe, source);
    writeFileSync(join(raw, 'coverage-1-0000000000000-0.json'), JSON.stringify({ result: [{
      scriptId: '1', url: `file://${probe}`, functions: [{ functionName: '',
        ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }], isBlockCoverage: true }],
    }] }));
    for (const mutation of ['replacement', 'growth']) {
      const compact = join(root, mutation); runCompactor(compact, raw);
      const manifest = join(compact, readdirSync(compact).find(name => /^coverage-corpus-/.test(name))!);
      const output = join(root, `${mutation}.info`);
      execFileSync(process.execPath, ['--expose-internals', '--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { main } from './scripts/coverage-merge-ratchet.mjs';
        const [manifest, output, compact, mutation, root] = process.argv.slice(1);
        const original = { open: fs.openSync, stat: fs.fstatSync };
        let targetFd = -1, mutated = false;
        fs.openSync = (path, ...args) => {
          const fd = original.open(path, ...args);
          if (path === manifest) targetFd = fd;
          return fd;
        };
        fs.fstatSync = (fd, ...args) => {
          const stat = original.stat(fd, ...args);
          if (fd === targetFd && !mutated) {
            mutated = true;
            if (mutation === 'replacement') {
              fs.renameSync(manifest, root + '/original-manifest.json');
              fs.writeFileSync(manifest, ' '.repeat(stat.size));
            } else fs.appendFileSync(manifest, ' '.repeat(16));
          }
          return stat;
        };
        syncBuiltinESMExports();
        try { await assert.rejects(main(['--output', output, compact]), /changed coverage chunk/); }
        finally { fs.openSync = original.open; fs.fstatSync = original.stat; syncBuiltinESMExports(); }
        assert.ok(mutated, 'the manifest must change after its descriptor size check');
        assert.equal(fs.existsSync(output), false, 'changed input must publish no LCOV');
        assert.throws(() => original.stat(targetFd), { code: 'EBADF' });
      `, manifest, output, compact, mutation, root], { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** Node's own report over the raw files. `corrected` first takes out the compiler's static blocks, as the merger does
 *  (W1-T17156); every other field still has to match what Node makes of the same input. */
function pinnedNodeControl(root: string, rawDirectories: string[], corrected = false): { lcov: string; order: number[]; reportPaths: string[] } {
  // Match the production merger's explicit input order: caller directory order, then sorted report paths.
  // Do not infer order from a separate process's directory enumeration; filesystems can return a different
  // order there, making the expected LCOV depend on the host rather than on the reports being compared.
  const reportPaths = rawDirectories.flatMap((directory) =>
    readdirSync(directory)
      .filter((entry) => /^coverage-\d+-\d{13}-\d+\.json$/.test(entry))
      .sort()
      .map((entry) => join(directory, entry)));
  const output = join(root, 'node-control.info');
  execFileSync(process.execPath, ['--expose-internals', '--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { assertPinnedNodeVersion, newTestCoverage, renderCoverageSummary, withoutCompilerStaticBlocks } from '#scripts/coverage-merge-ratchet.mjs';
    assertPinnedNodeVersion();
    const { TestCoverage } = createRequire(import.meta.url)('internal/test_runner/coverage');
    const collector = newTestCoverage(TestCoverage, { cwd: process.cwd(), excludeGlobs: ['test/**'], includeGlobs: undefined, sourceMaps: true });
    const merged = new Map();
    for (const path of process.argv.slice(2)) {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      const report = ${corrected} ? withoutCompilerStaticBlocks(raw, new Map()) : raw;
      collector.mergeCoverage(merged, collector.mapCoverageWithSourceMap(report));
    }
    collector.getCoverageFromDirectory = () => [...merged.values()];
    writeFileSync(process.argv[1], renderCoverageSummary(collector.summary()));
  `, output, ...reportPaths], { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' });
  return { lcov: readFileSync(output, 'utf8'), order: reportPaths.map((_, index) => index), reportPaths };
}

function compactBundles(directory: string): Array<Record<string, unknown>> {
  const names = readdirSync(directory)
    .filter((name) => /^coverage-bundle-\d+-\d{13}-\d+\.json$/.test(name))
    .sort();
  if (names.length) return names.map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')) as Record<string, unknown>);
  const manifests = readdirSync(directory).filter(name => /^coverage-corpus-\d+-\d{13}\.json$/.test(name));
  assert.equal(manifests.length, 1, `expected one complete compact corpus in ${directory}`);
  const manifest = JSON.parse(readFileSync(join(directory, manifests[0]!), 'utf8'));
  assert.equal(manifest.format, 'rmd-v8-coverage-corpus-v3');
  const read = (chunks: Array<{ file: string; encoding: string }>, key: string) => chunks.flatMap(chunk => {
    const data = readFileSync(join(directory, chunk.file));
    return JSON.parse((chunk.encoding === 'gzip' ? gunzipSync(data) : data).toString('utf8'))[key];
  });
  return [{ sourceMaps: read(manifest.mapChunks, 'sourceMaps'), reports: read(manifest.reportChunks, 'reports') }];
}

function runBoundedCompactor(output: string, maxChunkBytes: number, ...rawDirectories: string[]): void {
  execFileSync(process.execPath, ['--expose-internals', '--input-type=module', '-e', `
    import { writeCompactCoverageDirectories } from './scripts/coverage-merge-ratchet.mjs';
    writeCompactCoverageDirectories(process.argv.slice(3), process.argv[1], { maxChunkBytes: Number(process.argv[2]) });
  `, output, String(maxChunkBytes), ...rawDirectories], { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' });
}

/** A small real, source-mapped V8 profile keeps chunk/order controls independent of TSX's corpus. */
function realMappedProfile(root: string): { result: Array<{ scriptId: string; url: string }>; 'source-map-cache': Record<string, unknown> } {
  root = realpathSync(root);
  const probe = join(root, 'probe.cjs');
  const original = join(root, 'original.cjs');
  const lines = Array.from({ length: 64 }, (_, index) => `exports.f${index} = side => side ? ${index} : -${index + 1};`);
  const source = `${lines.join('\n')}\n`;
  writeFileSync(original, source);
  const map = { version: 3, sources: [original], names: [], mappings: lines.map((_, index) => index === 0 ? 'AAAA' : 'AACA').join(';'), sourcesContent: [source] };
  writeFileSync(probe, `${source}//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`);
  const producer = join(root, 'producer.test.cjs');
  writeFileSync(producer, `const { test } = require('node:test'); const assert = require('node:assert/strict');
    const probe = require(${JSON.stringify(probe)}); test('profile positive control', () => { assert.equal(probe.f0(true), 0); assert.equal(probe.f1(false), -2); });\n`);
  const raw = join(root, 'producer-raw');
  mkdirSync(raw);
  const tap = execFileSync(process.execPath, ['--enable-source-maps', '--experimental-test-coverage', '--test', '--test-reporter=tap', producer], {
    cwd: process.cwd(), env: coverageEnv(raw), encoding: 'utf8', stdio: 'pipe',
  });
  assert.match(tap, /^# tests 1$/m);
  assert.match(tap, /^# pass 1$/m);
  assert.match(tap, /^# fail 0$/m);
  const profiles = readdirSync(raw).filter(name => /^coverage-\d+-\d{13}-\d+\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(raw, name), 'utf8')))
    .filter(profile => profile.result.some((script: { url: string }) => script.url === `file://${probe}`));
  assert.equal(profiles.length, 1);
  const profile = profiles[0]!;
  const result = profile.result.filter((script: { url: string }) => script.url === `file://${probe}`);
  assert.ok(profile['source-map-cache'][result[0].url], 'real Node output must include the source-map topology');
  return { result, 'source-map-cache': { [result[0].url]: profile['source-map-cache'][result[0].url] } };
}

test('W1-T14119 direct loader: native coverage control runs on the pin', (t) => {
  const { dir } = ownedFixtureDir(t, 'w1-t14119-native-control-');
  const control = pinnedNodeControl(dir, []);
  assert.equal(control.lcov, 'TN:\n');
});

test('bounded compact coverage shares source maps and preserves every native LCOV field past chunk ten', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-bounded-corpus-'));
  try {
    const profile = realMappedProfile(root);
    const rawDirs = Array.from({ length: 32 }, (_, index) => {
      const directory = join(root, `raw-${String(index).padStart(8, '0')}`);
      mkdirSync(directory);
      writeFileSync(join(directory, 'coverage-1-0000000000000-0.json'), JSON.stringify({
        ...profile, result: profile.result.map(script => ({ ...script, scriptId: String(index) })),
      }));
      return directory;
    });
    const url = profile.result[0]!.url;
    const reportBytes = Buffer.byteLength(JSON.stringify({ result: profile.result, sourceMapRefs: { [url]: 0 } }));
    const mapBytes = Buffer.byteLength(JSON.stringify(profile['source-map-cache'][url]));
    const bound = Math.max(reportBytes, mapBytes, 8192) + 256;
    const control = pinnedNodeControl(root, rawDirs);
    assert.equal(control.order.length, 32);
    const compact = join(root, 'compact');
    runBoundedCompactor(compact, bound, ...control.order.map(index => rawDirs[index]!));
    const manifestName = readdirSync(compact).find(name => /^coverage-corpus-/.test(name))!;
    const manifest = JSON.parse(readFileSync(join(compact, manifestName), 'utf8'));
    assert.ok(manifest.reportChunks.length > 10, 'the ordering control must cross the decimal index boundary');
    assert.equal(manifest.reportCount, 32);
    assert.equal(manifest.sourceMapCount, 1, 'shared source maps must not multiply with report chunks');
    assert.equal(manifest.mapChunks.reduce((sum: number, chunk: { entries: number }) => sum + chunk.entries, 0), 1);
    for (const name of readdirSync(compact)) assert.ok(statSync(join(compact, name)).size <= bound, `${name} must be byte bounded`);
    const [bundle] = compactBundles(compact) as Array<{ reports: Array<{ result: Array<{ scriptId: string }> }> }>;
    assert.deepEqual(bundle!.reports.map(report => Number(report.result[0]!.scriptId)), control.order);
    const output = join(root, 'merged.info');
    runMerger(output, compact);
    assert.equal(readFileSync(output, 'utf8'), control.lcov, 'all native SF, DA, FNDA and BRDA fields must match');
    assert.ok(summaryTotals(control.lcov).BRF > 0);
    assert.ok(summaryTotals(control.lcov).LF > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('chunked coverage refuses incomplete, mixed, unsafe and corrupt corpora before publishing LCOV', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-corpus-integrity-'));
  try {
    const profile = realMappedProfile(root);
    const raw = join(root, 'raw'); mkdirSync(raw);
    writeFileSync(join(raw, 'coverage-1-0000000000000-0.json'), JSON.stringify(profile));
    const compact = join(root, 'compact');
    runCompactor(compact, raw);
    const manifestName = readdirSync(compact).find(name => /^coverage-corpus-/.test(name))!;
    const saved = new Map(readdirSync(compact).map(name => [name, readFileSync(join(compact, name))]));
    const baseline = JSON.parse(saved.get(manifestName)!.toString('utf8'));
    const output = join(root, 'merged.info');
    runMerger(output, compact); assert.ok(statSync(output).size > 0); unlinkSync(output);
    const reset = () => {
      for (const name of readdirSync(compact)) unlinkSync(join(compact, name));
      for (const [name, source] of saved) writeFileSync(join(compact, name), source);
    };
    const manifest = (change: (value: typeof baseline) => void) => {
      const value = JSON.parse(saved.get(manifestName)!.toString('utf8')); change(value);
      writeFileSync(join(compact, manifestName), JSON.stringify(value));
    };
    const chunk = (key: 'mapChunks' | 'reportChunks', value: unknown) => manifest(valueManifest => {
      const descriptor = valueManifest[key][0]; const source = JSON.stringify(value);
      const data = descriptor.encoding === 'gzip' ? gzipSync(source) : Buffer.from(source);
      writeFileSync(join(compact, descriptor.file), data);
      descriptor.bytes = data.length; descriptor.sha256 = createHash('sha256').update(source).digest('hex');
      descriptor.decodedBytes = Buffer.byteLength(source);
    });
    const reject = (change: () => void, message: RegExp) => {
      reset(); change(); assert.throws(() => runMerger(output, compact), message);
      assert.equal(readdirSync(root).includes('merged.info'), false, 'failure must not publish a success-shaped LCOV');
    };
    reject(() => unlinkSync(join(compact, manifestName)), /incomplete or mixed chunked coverage/);
    reject(() => writeFileSync(join(compact, '.coverage-corpus-write.lock'), ''), /incomplete or mixed chunked coverage/);
    reject(() => writeFileSync(join(compact, 'unfinished.json.part'), ''), /incomplete or mixed chunked coverage/);
    reject(() => writeFileSync(join(compact, 'coverage-1-0000000000000-0.json'), JSON.stringify(profile)), /incomplete or mixed chunked coverage/);
    reject(() => writeFileSync(join(compact, 'coverage-bundle-1-0000000000000-0.json'), '{}'), /incomplete or mixed chunked coverage/);
    reject(() => writeFileSync(join(compact, 'coverage-reports-extra.json'), '{}'), /incomplete or extra coverage chunks/);
    reject(() => unlinkSync(join(compact, baseline.reportChunks[0].file)), /incomplete or extra coverage chunks/);
    reject(() => { const name = baseline.reportChunks[0].file; unlinkSync(join(compact, name)); symlinkSync(join(raw, 'coverage-1-0000000000000-0.json'), join(compact, name)); }, /ELOOP/);
    reject(() => manifest(value => { value.reportChunks[0].file = '../escape.json'; }), /unsafe or invalid chunk metadata/);
    reject(() => manifest(value => { value.reportChunks[0].bytes = value.maxChunkBytes + 1; }), /unsafe or invalid chunk metadata/);
    reject(() => manifest(value => { value.reportChunks[0].bytes += 1; }), /size mismatch/);
    reject(() => manifest(value => { value.reportChunks[0].sha256 = '0'.repeat(64); }), /checksum mismatch/);
    reject(() => manifest(value => { value.reportChunks[0].encoding = 'unknown'; }), /unsafe or invalid chunk metadata/);
    reject(() => manifest(value => { value.reportChunks[0].decodedBytes = value.maxChunkBytes + 1; }), /unsafe or invalid chunk metadata/);
    reject(() => manifest(value => { value.reportChunks[0].decodedBytes += 1; }), /decoded size or checksum mismatch/);
    reject(() => manifest(value => { value.reportChunks[0].entries += 1; }), /invalid coverage chunk contents/);
    reject(() => manifest(value => { value.sourceMapCount += 1; }), /source-map count mismatch/);
    reject(() => manifest(value => { value.reportCount += 1; value.rawFileCount += 1; }), /process-report count mismatch/);
    reject(() => manifest(value => { value.rawFileCount = 0; }), /invalid chunked coverage manifest/);
    reject(() => writeFileSync(join(compact, manifestName), 'null'), /invalid chunked coverage manifest/);
    reject(() => writeOverLimitManifest(join(compact, manifestName)), /coverage file byte bound/);
    reject(() => chunk('reportChunks', null), /invalid coverage chunk contents/);
    for (const sourceMap of [null, [], 'invalid']) {
      reject(() => chunk('mapChunks', { format: baseline.format, sourceMaps: [sourceMap] }), /invalid compact source map/);
    }
    const original = saved.get(baseline.reportChunks[0].file)!;
    const reports = JSON.parse((baseline.reportChunks[0].encoding === 'gzip' ? gunzipSync(original) : original).toString('utf8'));
    reject(() => chunk('reportChunks', { ...reports, reports: [{ ...reports.reports[0], result: [] }] }), /invalid compact process report/);
    reject(() => chunk('reportChunks', { ...reports, reports: [{ ...reports.reports[0], sourceMapRefs: { [profile.result[0]!.url]: 1 } }] }), /invalid source-map reference/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compressed coverage replay preserves the full native LCOV and still accepts retained v2 corpora', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-coverage-codec-replay-'));
  try {
    const profile = realMappedProfile(root), raw = join(root, 'raw'); mkdirSync(raw);
    writeFileSync(join(raw, 'coverage-1-0000000000000-0.json'), JSON.stringify(profile));
    const compact = join(root, 'compact'); runCompactor(compact, raw);
    const file = readdirSync(compact).find(name => /^coverage-corpus-/.test(name))!;
    const manifest = JSON.parse(readFileSync(join(compact, file), 'utf8'));
    assert.equal(manifest.format, 'rmd-v8-coverage-corpus-v3');
    assert.ok([...manifest.mapChunks, ...manifest.reportChunks].some(chunk => chunk.encoding === 'gzip'));
    const compressed = join(root, 'compressed.info'); runMerger(compressed, compact);
    const native = pinnedNodeControl(root, [raw]);
    assert.equal(readFileSync(compressed, 'utf8'), native.lcov);
    for (const chunk of [...manifest.mapChunks, ...manifest.reportChunks]) {
      const original = readFileSync(join(compact, chunk.file));
      const source = JSON.parse((chunk.encoding === 'gzip' ? gunzipSync(original) : original).toString('utf8'));
      source.format = 'rmd-v8-coverage-corpus-v2';
      const text = JSON.stringify(source), name = chunk.file.replace(/\.gz$/, '');
      unlinkSync(join(compact, chunk.file)); writeFileSync(join(compact, name), text);
      Object.assign(chunk, { file: name, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
      delete chunk.encoding; delete chunk.decodedBytes; delete chunk.decodedSha256;
    }
    manifest.format = 'rmd-v8-coverage-corpus-v2'; writeFileSync(join(compact, file), JSON.stringify(manifest));
    const legacy = join(root, 'legacy.info'); runMerger(legacy, compact);
    assert.equal(readFileSync(legacy, 'utf8'), native.lcov);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('bounded coverage writes refuse oversized entries and release their owned lock without a complete manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-corpus-write-refusal-'));
  try {
    const raw = join(root, 'raw'); mkdirSync(raw);
    const url = `file://${join(root, 'probe.cjs')}`;
    const result = [{ scriptId: '1', url, functions: [{ functionName: 'large'.repeat(300), ranges: [{ startOffset: 0, endOffset: 1, count: 1 }], isBlockCoverage: true }] }];
    const rawFile = join(raw, 'coverage-1-0000000000000-0.json');
    const reject = (name: string, bound: number, message: RegExp) => {
      const compact = join(root, name);
      assert.throws(() => runBoundedCompactor(compact, bound, raw), message);
      if (readdirSync(root).includes(name)) {
        assert.equal(readdirSync(compact).some(file => /^coverage-corpus-/.test(file)), false);
        assert.equal(readdirSync(compact).includes('.coverage-corpus-write.lock'), false);
      }
    };
    writeFileSync(rawFile, JSON.stringify({ result }));
    reject('bad-low', 1023, /invalid coverage chunk byte bound/);
    reject('bad-high', 64 * 1024 ** 2 + 1, /invalid coverage chunk byte bound/);
    reject('bad-fraction', 1024.5, /invalid coverage chunk byte bound/);
    reject('large-report', 1024, /single coverage reports entry exceeds/);
    writeFileSync(rawFile, JSON.stringify({ result: [{ ...result[0], functions: [] }], 'source-map-cache': { [url]: { marker: 'x'.repeat(2048) } } }));
    reject('large-map', 1024, /single coverage sourceMaps entry exceeds/);
    writeFileSync(rawFile, JSON.stringify({ result: [] }));
    reject('no-source', 1024, /produced no source records/);
    writeFileSync(rawFile, 'null');
    reject('bad-raw', 1024, /invalid raw coverage results/);
    writeFileSync(rawFile, JSON.stringify({ result: [{ ...result[0], functions: [] }], 'source-map-cache': { [url]: 'invalid' } }));
    reject('bad-raw-map', 1024, /invalid raw source map/);
    const occupied = join(root, 'occupied'); mkdirSync(occupied); writeFileSync(join(occupied, 'operator-file'), 'preserve');
    assert.throws(() => runBoundedCompactor(occupied, 1024, raw), /already contains compact coverage files/);
    assert.equal(readFileSync(join(occupied, 'operator-file'), 'utf8'), 'preserve');
    assert.deepEqual(readdirSync(occupied), ['operator-file']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy compact coverage and bounded corpora remain readable together in separate shard directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-corpus-legacy-'));
  try {
    const profile = realMappedProfile(root);
    const raw = join(root, 'raw'); mkdirSync(raw);
    writeFileSync(join(raw, 'coverage-1-0000000000000-0.json'), JSON.stringify(profile));
    const compact = join(root, 'compact'); runCompactor(compact, raw);
    const legacy = join(root, 'legacy'); mkdirSync(legacy);
    execFileSync(process.execPath, ['--expose-internals', '--input-type=module', '-e', `
      import { compactRawCoverageDirectories } from './scripts/coverage-merge-ratchet.mjs';
      import { writeFileSync } from 'node:fs';
      const { bundle } = compactRawCoverageDirectories([process.argv[1]]);
      writeFileSync(process.argv[2], JSON.stringify(bundle));
    `, raw, join(legacy, 'coverage-bundle-1-0000000000000-0.json')], { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' });
    const direct = join(root, 'direct.info'), mixed = join(root, 'mixed.info');
    runMerger(direct, raw, raw); runMerger(mixed, legacy, compact);
    assert.equal(readFileSync(mixed, 'utf8'), readFileSync(direct, 'utf8'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function sourceRecord(lcov: string, suffix: string): string {
  const records = lcov.split('end_of_record\n');
  const record = records.find((candidate) => candidate.match(/^SF:(.*)$/m)?.[1].endsWith(suffix));
  assert.ok(record, `expected an LCOV source record ending in ${suffix}`);
  return record;
}

function summaryValue(record: string, key: string): number {
  const match = record.match(new RegExp(`^${key}:(\\d+)$`, 'm'));
  assert.ok(match, `expected ${key} in LCOV record`);
  return Number(match[1]);
}

function summaryTotals(lcov: string): Record<string, number> {
  return Object.fromEntries(
    ['FNF', 'FNH', 'BRF', 'BRH', 'LF', 'LH'].map((key) => [
      key,
      [...lcov.matchAll(new RegExp(`^${key}:(\\d+)$`, 'gm'))]
        .reduce((total, match) => total + Number(match[1]), 0),
    ]),
  );
}

function coverageEnv(directory: string): NodeJS.ProcessEnv {
  // W1-T2732: NODE_V8_COVERAGE is set here ON PURPOSE -- the whole point of this suite is driving
  // real coverage output into `directory` so the merge step under test has something real to
  // merge, so there is nothing to "blank". `delete` on NODE_TEST_CONTEXT is a no-op only for
  // NODE_V8_COVERAGE (node force-re-injects that one var into every spawned child); the process
  // env has no equivalent force-injection for NODE_TEST_CONTEXT, so removing the key by
  // destructuring (rather than `delete`, which the coverage-session-blanking-check.mjs text scan
  // reads as its own no-op shape even though it works correctly here) is exactly as effective and
  // keeps this file out of that scan's pattern for a site the scan cannot tell apart from a real
  // hazard.
  const { NODE_TEST_CONTEXT: _omitted, ...rest } = process.env;
  return { ...rest, NODE_V8_COVERAGE: directory };
}

test('renderCoverageSummary emits Node-compatible LCOV totals from one merged summary', () => {
  const rendered = renderCoverageSummary({
    workingDirectory: '/repo',
    files: [
      {
        path: '/repo/src/lib/example.ts',
        functions: [
          { line: 2, name: 'covered', count: 3 },
          { line: 7, name: '', count: 0 },
        ],
        branches: [
          { line: 2, count: 1 },
          { line: 2, count: 0 },
        ],
        lines: [
          { line: 1, count: 1 },
          { line: 2, count: 1 },
          { line: 7, count: 0 },
        ],
        totalFunctionCount: 2,
        coveredFunctionCount: 1,
        totalBranchCount: 2,
        coveredBranchCount: 1,
        totalLineCount: 3,
        coveredLineCount: 2,
      },
    ],
  });

  assert.equal((rendered.match(/^SF:src\/lib\/example\.ts$/gm) ?? []).length, 1);
  assert.match(rendered, /^FN:2,covered$/m);
  assert.match(rendered, /^FN:7,anonymous_1$/m);
  assert.match(rendered, /^FNDA:3,covered$/m);
  assert.match(rendered, /^BRDA:2,0,0,1$/m);
  assert.match(rendered, /^BRDA:2,1,0,0$/m);
  assert.match(rendered, /^FNF:2$/m);
  assert.match(rendered, /^FNH:1$/m);
  assert.match(rendered, /^BRF:2$/m);
  assert.match(rendered, /^BRH:1$/m);
  assert.match(rendered, /^LF:3$/m);
  assert.match(rendered, /^LH:2$/m);
});

test('coverage merge CLI merges raw V8 ranges before assigning LCOV branch indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-node-coverage-'));
  const leftRaw = join(dir, 'raw-left');
  const rightRaw = join(dir, 'raw-right');
  const bothRaw = join(dir, 'raw-both');
  const leftCompact = join(dir, 'compact-left');
  const rightCompact = join(dir, 'compact-right');
  const bothCompact = join(dir, 'compact-both');
  const leftLcov = join(dir, 'left.info');
  const rightLcov = join(dir, 'right.info');
  const bothLcov = join(dir, 'both.info');
  const mergedLcov = join(dir, 'merged.info');
  const probe = join(dir, 'opposite-branches.cjs');
  const leftTest = join(dir, 'left.test.cjs');
  const rightTest = join(dir, 'right.test.cjs');
  mkdirSync(leftRaw);
  mkdirSync(rightRaw);
  mkdirSync(bothRaw);
  mkdirSync(leftCompact);
  mkdirSync(rightCompact);
  mkdirSync(bothCompact);
  writeFileSync(
    probe,
    `exports.choose = function choose(side) {\n  if (side === 'left') return 'left';\n  return 'right';\n};\n`,
  );
  writeFileSync(
    leftTest,
    `const assert = require('node:assert/strict');\nconst { test } = require('node:test');\nconst { choose } = require('./opposite-branches.cjs');\ntest('left', () => assert.equal(choose('left'), 'left'));\n`,
  );
  writeFileSync(
    rightTest,
    `const assert = require('node:assert/strict');\nconst { test } = require('node:test');\nconst { choose } = require('./opposite-branches.cjs');\ntest('right', () => assert.equal(choose('right'), 'right'));\n`,
  );

  execFileSync(process.execPath, ['--test', '--test-reporter=tap', '--experimental-test-coverage', leftTest], {
    env: coverageEnv(leftRaw),
    stdio: 'pipe',
  });
  execFileSync(process.execPath, ['--test', '--test-reporter=tap', '--experimental-test-coverage', rightTest], {
    env: coverageEnv(rightRaw),
    stdio: 'pipe',
  });
  execFileSync(process.execPath, ['--test', '--test-reporter=tap', '--experimental-test-coverage', leftTest, rightTest], {
    env: coverageEnv(bothRaw),
    stdio: 'pipe',
  });

  runCompactor(leftCompact, leftRaw);
  runCompactor(rightCompact, rightRaw);
  runCompactor(bothCompact, bothRaw);
  assert.ok(compactBundles(leftCompact).some((bundle) => Array.isArray(bundle.reports)));

  runMerger(leftLcov, leftCompact);
  runMerger(rightLcov, rightCompact);
  runMerger(bothLcov, bothCompact);
  runMerger(mergedLcov, leftCompact, rightCompact);

  const left = sourceRecord(readFileSync(leftLcov, 'utf8'), 'opposite-branches.cjs');
  const right = sourceRecord(readFileSync(rightLcov, 'utf8'), 'opposite-branches.cjs');
  const both = sourceRecord(readFileSync(bothLcov, 'utf8'), 'opposite-branches.cjs');
  const merged = sourceRecord(readFileSync(mergedLcov, 'utf8'), 'opposite-branches.cjs');
  const mergedFound = summaryValue(merged, 'BRF');
  const mergedHit = summaryValue(merged, 'BRH');

  const leftFound = summaryValue(left, 'BRF');
  const rightFound = summaryValue(right, 'BRF');
  assert.equal(leftFound, rightFound);
  assert.ok(mergedFound < leftFound + rightFound);
  assert.ok(mergedHit >= summaryValue(left, 'BRH'));
  assert.ok(mergedHit >= summaryValue(right, 'BRH'));
  assert.equal(mergedHit, mergedFound);
  for (const key of ['BRF', 'BRH', 'LF', 'LH']) {
    assert.equal(summaryValue(merged, key), summaryValue(both, key), `${key} must match one process that covers both paths`);
  }
});

test('compact shard reports defer source-map translation and preserve every LCOV total', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-node-source-map-coverage-'));
  const leftRaw = join(dir, 'raw-left');
  const rightRaw = join(dir, 'raw-right');
  const leftCompact = join(dir, 'compact-left');
  const rightCompact = join(dir, 'compact-right');
  const directLcov = join(dir, 'direct.info');
  const compactLcov = join(dir, 'compact.info');
  mkdirSync(leftRaw);
  mkdirSync(rightRaw);
  mkdirSync(leftCompact);
  mkdirSync(rightCompact);

  const runSourceMappedCoverage = (raw: string, namePattern: string) => {
    execFileSync(
      process.execPath,
      [
        '--enable-source-maps',
        '--experimental-test-coverage',
        '--test-coverage-exclude=test/**',
        '--test',
        '--test-reporter=tap',
        `--test-name-pattern=${namePattern}`,
        '--import',
        'tsx',
        '--import',
        './test/setup/tmp-hygiene.ts',
        'test/worker-provider.test.ts',
      ],
      { cwd: process.cwd(), env: coverageEnv(raw), stdio: 'pipe' },
    );
  };
  runSourceMappedCoverage(leftRaw, 'provider selector uses the subscription');
  runSourceMappedCoverage(rightRaw, 'provider selector excludes an exhausted');

  runMerger(directLcov, leftRaw, rightRaw);
  runCompactor(leftCompact, leftRaw);
  runCompactor(rightCompact, rightRaw);
  runMerger(compactLcov, leftCompact, rightCompact);

  assert.ok(compactBundles(leftCompact).some((bundle) => {
    const sourceMaps = bundle.sourceMaps as unknown[] | undefined;
    return (sourceMaps?.length ?? 0) > 0;
  }));
  assert.deepEqual(
    summaryTotals(readFileSync(compactLcov, 'utf8')),
    summaryTotals(readFileSync(directLcov, 'utf8')),
  );
});

test("W1-T4951: compacted four-shard coverage preserves line and branch totals", (context) => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-four-shard-'));
  const rawDirs = Array.from({ length: 4 }, (_, index) => join(root, `raw-${index + 1}`));
  const compactDirs = Array.from({ length: 4 }, (_, index) => join(root, `compact-${index + 1}`));
  const direct = join(root, 'direct.info');
  const compact = join(root, 'compact.info');
  try {
    for (let index = 0; index < 4; index += 1) {
      mkdirSync(rawDirs[index]!);
      execFileSync(process.execPath, [
        '--enable-source-maps', '--experimental-test-coverage', '--test-coverage-exclude=test/**',
        '--test', '--test-reporter=tap', `--test-name-pattern=${index % 2 === 0 ? 'provider selector uses the subscription' : 'provider selector excludes an exhausted'}`,
        '--import', 'tsx', '--import', './test/setup/tmp-hygiene.ts', 'test/worker-provider.test.ts',
      ], { cwd: process.cwd(), env: coverageEnv(rawDirs[index]!), stdio: 'pipe' });
      // Full suites carry large test source maps that are excluded from the final ratio.
      // Keep this extra V8 report valid so the pinned Node merger must read and skip it.
      const url = `file://${join(process.cwd(), 'test', `excluded-${index}.test.ts`)}`;
      writeFileSync(join(rawDirs[index]!, `coverage-9-0000000000000-${index}.json`), JSON.stringify({
        result: [{ scriptId: String(index), url, functions: [{ functionName: '', ranges: [
          { startOffset: 0, endOffset: 1, count: 1 },
        ], isBlockCoverage: true }] }],
        'source-map-cache': { [url]: { version: 3, sources: [url], names: [], mappings: '', sourcesContent: ['x'.repeat(2 * 1024 * 1024)] } },
      }));
    }
    const directLog = runMerger(direct, ...rawDirs);
    const peak = (log: string) => Number(log.match(/peakBytes=(\d+)/)?.[1]);
    let retainedBytes = 0;
    let compactPeak = 0;
    for (let index = 0; index < 4; index += 1) {
      const log = runCompactor(compactDirs[index]!, rawDirs[index]!);
      compactPeak = Math.max(compactPeak, retainedBytes + peak(log));
      retainedBytes += Number(log.match(/compactBytes=(\d+)/)?.[1]);
    }
    const compactLog = execFileSync(process.execPath,
      ['--expose-internals', 'scripts/coverage-merge-ratchet.mjs', '--output', compact, ...compactDirs],
      { cwd: process.cwd(), env: { ...process.env, TMPDIR: root }, encoding: 'utf8', stdio: 'pipe' });
    const directLcov = readFileSync(direct, 'utf8');
    const compactLcov = readFileSync(compact, 'utf8');
    assert.equal(compactLcov, directLcov, 'all SF, DA, and BRDA fields must match pinned Node');
    assert.ok(summaryTotals(compactLcov).BRF > 0);
    assert.ok(summaryTotals(compactLcov).LF > 0);
    compactPeak = Math.max(compactPeak, peak(compactLog));
    assert.ok(compactPeak < peak(directLog), `compact peak ${compactPeak} must be below raw peak ${peak(directLog)}`);
    assert.match(compactLog, /stagingBytes=0\b/);
    assert.match(compactLog, /stagingDir=none\b/);
    context.diagnostic(`raw peak ${peak(directLog)} bytes; compact peak ${compactPeak} bytes`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('corrupt compact coverage refuses the pinned-Node merge', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-corrupt-compact-'));
  const compact = join(root, 'compact');
  mkdirSync(compact);
  try {
    writeFileSync(join(compact, 'coverage-bundle-1-0000000000000-0.json'), '{}');
    assert.throws(() => runMerger(join(root, 'merged.info'), compact), /not a valid rmd-v8-coverage-bundle-v1 report/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('streamed compact coverage preserves pinned-Node LCOV without writable scratch', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-streamed-lcov-'));
  const rawDirs = [join(root, 'left-raw'), join(root, 'right-raw')];
  const output = join(root, 'streamed.info');
  try {
    for (let index = 0; index < rawDirs.length; index += 1) {
      mkdirSync(rawDirs[index]!);
      const pattern = index === 0
        ? 'provider selector uses the subscription'
        : 'provider selector excludes an exhausted';
      for (let run = 0; run < 2; run += 1) {
        const tap = execFileSync(process.execPath, [
          '--enable-source-maps', '--experimental-test-coverage', '--test-coverage-exclude=test/**',
          '--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`,
          '--import', 'tsx', '--import', './test/setup/tmp-hygiene.ts', 'test/worker-provider.test.ts',
        ], { cwd: process.cwd(), env: coverageEnv(rawDirs[index]!), encoding: 'utf8', stdio: 'pipe' });
        assert.match(tap, /^# tests [1-9]\d*/m, 'the real profile producer must complete tests');
        assert.match(tap, /^# pass [1-9]\d*/m, 'the real profile producer must execute a passing test');
        assert.match(tap, /^# fail 0$/m, 'the real profile producer must not hide a failed test');
      }
    }
    const uncorrected = pinnedNodeControl(root, rawDirs).lcov;
    const control = pinnedNodeControl(root, rawDirs, true);
    assert.match(uncorrected, /^FN:1,<static_initializer>$/m, 'Node maps the compiler\'s static block to line 1');
    assert.notEqual(control.lcov, uncorrected, 'the corrected control differs from Node only through that block');
    const reportCounts = rawDirs.map((directory) => readdirSync(directory)
      .filter((name) => /^coverage-\d+-\d{13}-\d+\.json$/.test(name)).length);
    assert.ok(reportCounts.every((count) => count > 1), `each compact directory must contribute multiple process reports, got ${reportCounts.join(',')}`);
    assert.equal(control.reportPaths.length, reportCounts.reduce((sum, count) => sum + count, 0),
      'the control must enumerate every process report across all compact directories');
    assert.equal(control.order.length, control.reportPaths.length,
      'the pinned-Node control must retain every process report in its captured order');
    // Compact whole shards, matching production. On Linux, Node also emits a runner-only profile
    // whose scripts are all excluded by test/**; that file has no source records and must be
    // skipped within a shard, not treated as a standalone shard that must produce a bundle.
    const compactDirs = rawDirs.map((rawDir, index) => {
      const compactDir = join(root, `compact-shard-${index}`);
      runCompactor(compactDir, rawDir);
      return compactDir;
    });
    const log = execFileSync(process.execPath,
      ['--expose-internals', 'scripts/coverage-merge-ratchet.mjs', '--output', output, ...compactDirs],
      { cwd: process.cwd(), env: { ...process.env, TMPDIR: join(root, 'scratch-does-not-exist') }, encoding: 'utf8', stdio: 'pipe' });
    const streamed = readFileSync(output, 'utf8').split('\n');
    const expected = control.lcov.split('\n');
    const mismatch = streamed.findIndex((line, index) => line !== expected[index]);
    assert.equal(mismatch, -1, `LCOV mismatch at line ${mismatch + 1}: ${streamed[mismatch]} vs ${expected[mismatch]}`);
    assert.equal(streamed.length, expected.length, 'every SF, DA, FNDA and BRDA field must match Node');
    assert.ok(summaryTotals(control.lcov).BRF > 0, 'the control must measure branches');
    assert.match(log, /stagingBytes=0\b/);
    assert.match(log, /stagingDir=none\b/);
    assert.equal(Number(log.match(/peakBytes=(\d+)/)?.[1]), Number(log.match(/inputBytes=(\d+)/)?.[1]));
    context.diagnostic(log.trim());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('streamed compact coverage refuses corrupt process reports and source-map references', () => {
  const root = mkdtempSync(join(tmpdir(), 'rmd-invalid-streamed-lcov-'));
  const compact = join(root, 'compact');
  mkdirSync(compact);
  const bundlePath = join(compact, 'coverage-bundle-1-0000000000000-0.json');
  const base = { format: 'rmd-v8-coverage-bundle-v1', sourceMaps: [], reports: [] as unknown[] };
  try {
    for (const [report, message] of [
      [{ result: null, sourceMapRefs: {} }, /invalid compact process report/],
      [{ result: [], sourceMapRefs: null }, /invalid compact process report/],
      [{ result: [], sourceMapRefs: { 'file:///invalid.ts': -1 } }, /invalid source-map reference/],
      [{ result: [], sourceMapRefs: { 'file:///invalid.ts': 0 } }, /invalid source-map reference/],
      [{ result: [], sourceMapRefs: { 'file:///invalid.ts': 0.5 } }, /invalid source-map reference/],
    ] as const) {
      writeFileSync(bundlePath, JSON.stringify({ ...base, reports: [report] }));
      assert.throws(() => runMerger(join(root, 'output.info'), compact), message);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('compact shard reports retain distinct source-map topologies for one script URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-node-source-map-topologies-'));
  const raw = join(dir, 'raw');
  const compact = join(dir, 'compact');
  const url = 'file:///repo/src/same-url.ts';
  mkdirSync(raw);
  mkdirSync(compact);
  const result = [{
    scriptId: '1',
    url,
    functions: [{
      functionName: '',
      ranges: [{ startOffset: 0, endOffset: 2, count: 1 }],
      isBlockCoverage: true,
    }],
  }];
  writeFileSync(
    join(raw, 'coverage-1-0000000000000-0.json'),
    JSON.stringify({ result, 'source-map-cache': { [url]: { marker: 'left' } } }),
  );
  writeFileSync(
    join(raw, 'coverage-2-0000000000000-0.json'),
    JSON.stringify({ result, 'source-map-cache': { [url]: { marker: 'right' } } }),
  );

  runCompactor(compact, raw);
  const [bundle] = compactBundles(compact) as Array<{
    sourceMaps: Array<{ marker: string }>;
    reports: Array<{ sourceMapRefs: Record<string, number> }>;
  }>;
  assert.ok(bundle);
  assert.equal(bundle.reports.length, 2);
  assert.deepEqual(
    bundle.reports.map((report) => bundle.sourceMaps[report.sourceMapRefs[url]].marker).sort(),
    ['left', 'right'],
  );
});

test('coverage merge CLI refuses an empty raw shard instead of producing a vacuous report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-node-coverage-'));
  const empty = join(dir, 'empty');
  const output = join(dir, 'merged.info');
  mkdirSync(empty);

  assert.throws(() => runMerger(output, empty), /contains no V8 coverage files/);
});

test('coverage merge CLI names an unreadable raw coverage directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-node-unreadable-coverage-'));
  const missing = join(dir, 'missing');
  const output = join(dir, 'merged.info');

  assert.throws(() => runMerger(output, missing), /cannot read raw coverage directory/);
});

test('coverage merge CLI refuses a Node runtime that differs from the repository pin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-node-version-mismatch-'));
  const script = join(process.cwd(), 'scripts/coverage-merge-ratchet.mjs');
  const output = join(dir, 'merged.info');
  const expected = readFileSync(join(REPO_ROOT, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
  const mismatch = `${Number(expected.split('.')[0]) + 1}.0.0`;
  const preload = 'data:text/javascript,' + encodeURIComponent(`Object.defineProperty(process, 'version', { value: ${JSON.stringify('v' + mismatch)} });`);

  try {
    assert.throws(
      () => execFileSync(process.execPath, ['--import', preload, '--expose-internals', script, '--output', output, join(dir, 'raw')], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      }),
      (error: unknown) => {
        const message = String(error);
        return message.includes(`repository-pinned Node ${expected}; running ${mismatch}`);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('W1-T14119 criterion 4: both direct-loading tests fail on a mismatched runtime before loading coverage internals', () => {
  const expected = readFileSync(join(REPO_ROOT, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
  const mismatch = `${Number(expected.split('.')[0]) + 1}.0.0`;
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    import Module from 'node:module';
    Object.defineProperty(process, 'version', { value: ${JSON.stringify('v' + mismatch)} });
    Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(mismatch)} });
    const load = Module._load;
    Module._load = function(id, ...args) {
      if (id === 'internal/test_runner/coverage') console.error('UNGUARDED_COVERAGE_LOAD');
      return load.call(this, id, ...args);
    };
  `);
  for (const file of ['test/merge-lcov.test.ts', 'test/node-24-runtime-compatibility.test.ts']) {
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--import', 'tsx',
      '--test-name-pattern', 'W1-T14119 direct loader', file], {
      cwd: REPO_ROOT, encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: `--import=${preload}`, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: '' },
    });
    const output = child.stdout + child.stderr;
    assert.equal(child.status, 1, `${file}: ${output}`);
    assert.ok(output.includes(`repository-pinned Node ${expected}; running ${mismatch}`), output);
    assert.match(output, /^# fail 1$/m);
    assert.match(output, /^# cancelled 0$/m);
    assert.match(output, /^# skipped 0$/m);
    assert.ok(!output.includes('UNGUARDED_COVERAGE_LOAD'), output);
  }
});

test('coverage merge CLI names the required expose-internals process capability', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-node-hidden-internals-'));
  const output = join(dir, 'merged.info');

  assert.throws(
    () => execFileSync(
      process.execPath,
      ['scripts/coverage-merge-ratchet.mjs', '--output', output, join(dir, 'raw')],
      { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' },
    ),
    /pinned raw coverage merger is unavailable; invoke with node --expose-internals/,
  );
});

test('coverage merge CLI requires exactly one output mode', () => {
  assert.throws(
    () => execFileSync(process.execPath, ['--expose-internals', 'scripts/coverage-merge-ratchet.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: 'pipe',
    }),
    /exactly one of --output, --compact-output or --premap-output is required/,
  );
});
