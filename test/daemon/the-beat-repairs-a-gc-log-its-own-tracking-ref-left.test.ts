// @source-text-subject: execute the shell repair function independently with real Git.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { REPO_ROOT } from '#test/helpers/repo-root.js';
import { gitRepo } from '#test/helpers/git-repo.js';

const source = readFileSync(join(REPO_ROOT, 'scripts/fleet-heartbeat.sh'), 'utf8');
const repair = source.slice(source.indexOf('heal_own_gc_log()'), source.indexOf('GC_REPAIRED="$(heal_own_gc_log)"'));
for (const [index, content, removed] of [
  ["W1-T13852 criterion 2", "warning: reflog of 'refs/remotes/origin/heartbeat' references pruned commits\n", true],
  ["W1-T13852 criterion 4", "warning: too many unreachable loose objects\n", false],
  ["W1-T13852 criterion 5", "warning: reflog of 'refs/remotes/origin/another' references pruned commits\n", false],
] as const) {
  test(`${index}: repair only its exact warning`, t => {
    const { dir } = gitRepo({ scope: t });
    const log = join(dir, '.git/gc.log');
    writeFileSync(log, content);
    execFileSync('bash', ['-c', `${repair}\nheal_own_gc_log`], {
      env: { ...process.env, INSTALL_DIR: dir, REMOTE: 'origin', BRANCH: 'heartbeat' },
    });
    assert.equal(existsSync(log), !removed);
    if (!removed) assert.equal(readFileSync(log, 'utf8'), content);
  });
}

const ref = 'refs/remotes/origin/heartbeat-azure';
const warning = `warning: reflog of '${ref}' references pruned commits`;
const base = execFileSync('git', ['show', 'origin/main:scripts/fleet-heartbeat.sh'], { cwd: REPO_ROOT, encoding: 'utf8' });

function probe(dir: string, script: string) {
  const start = script.indexOf('GC_VERDICT="unknown — gc probe unavailable"');
  const end = script.indexOf('\n# ── probe: refs of the install clone', start);
  assert.ok(start >= 0 && end > start);
  const healing = script.includes('heal_own_gc_log()') ? `${repair}\nGC_REPAIRED="$(heal_own_gc_log)"` : 'GC_REPAIRED=none';
  return execFileSync('bash', ['-c', `
    gc_mount_targets() { printf 'tree\ttest\tdocker\t%s\n' "$INSTALL_DIR"; }
    ${healing}
    ${script.slice(start, end)}
    printf 'gc_verdict=%s\ngc_repaired=%s\ngc_disabled_reason=%s\n' "$GC_VERDICT" "$GC_REPAIRED" "$GC_DISABLED_REASON"
  `], { encoding: 'utf8', env: { ...process.env, INSTALL_DIR: dir, REMOTE: 'origin', BRANCH: 'heartbeat-azure', STATE_FILE: join(dir, 'state/heartbeat-last.txt'), NOW_ISO: new Date().toISOString(), RMD_HEARTBEAT_DRY_RUN: '1' } });
}

function staleReflog(t: import('node:test').TestContext) {
  const repo = gitRepo({ scope: t });
  const privateStore = gitRepo({ scope: t });
  privateStore.git('commit', '--allow-empty', '-m', 'private beat');
  const held = repo.git('rev-parse', 'HEAD');
  repo.git('update-ref', '--create-reflog', ref, held);
  execFileSync('git', ['-C', repo.dir, 'update-ref', ref, privateStore.git('rev-parse', 'HEAD')], {
    env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(privateStore.dir, '.git/objects') },
  });
  repo.git('update-ref', ref, held);
  privateStore.cleanup();
  return repo;
}

function gc(dir: string) {
  const result = spawnSync('git', ['-C', dir, '-c', 'gc.autoDetach=false', 'gc'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stderr;
}

test('W1-T13852 criterion 1: removed private store leaves a real pruned-commit warning and base retains gc.log', t => {
  const repo = staleReflog(t);
  const stderr = gc(repo.dir);
  assert.ok(stderr.includes(warning), stderr);
  const log = join(repo.dir, '.git/gc.log');
  writeFileSync(log, `${warning}\n`);
  const output = probe(repo.dir, base);
  // The installed multi-tree probe calls a newly observed disabled gc first-seen.
  assert.match(output, /gc_verdict=first-seen/);
  assert.ok(output.includes(`gc_disabled_reason=${warning}`));
  assert.equal(readFileSync(log, 'utf8'), `${warning}\n`);
});

test('W1-T13852 criterion 2: repair removes the real stale reflog and subsequent gc is clean', t => {
  const repo = staleReflog(t);
  assert.ok(gc(repo.dir).includes(warning));
  const log = join(repo.dir, '.git/gc.log');
  writeFileSync(log, `${warning}\n`);
  const output = probe(repo.dir, source);
  assert.match(output, /gc_verdict=ok/);
  assert.ok(output.includes(`gc_repaired=${ref}\n${warning}\n`), output);
  assert.equal(existsSync(log), false);
  assert.equal(existsSync(join(repo.dir, '.git/logs', ref)), false);
  assert.equal(repo.git('for-each-ref', '--format=%(refname)', ref), '');
  assert.equal(gc(repo.dir).includes('references pruned commits'), false);
  assert.equal(existsSync(log), false);
});

test('W1-T13852 criterion 3: exclude only the beat from ordinary fetch once and preserve explicit gardener fetch', t => {
  const origin = gitRepo({ scope: t });
  origin.git('branch', 'heartbeat-azure');
  origin.git('branch', 'another');
  const repo = gitRepo({ scope: t, cloneFrom: origin.dir });
  origin.git('commit', '--allow-empty', '-m', 'advance ordinary branches');
  origin.git('branch', '-f', 'another', 'HEAD');
  origin.git('branch', '-f', 'heartbeat-azure', 'HEAD');
  const before = repo.git('config', '--get-all', 'remote.origin.fetch');
  writeFileSync(join(repo.dir, '.git/gc.log'), `${warning}\n`);
  probe(repo.dir, source);
  probe(repo.dir, source);
  assert.equal(repo.git('config', '--get-all', 'remote.origin.fetch'), `${before}\n^refs/heads/heartbeat-azure`);
  repo.git('fetch', 'origin');
  assert.equal(repo.git('for-each-ref', '--format=%(refname)', ref), '');
  assert.equal(existsSync(join(repo.dir, '.git/logs', ref)), false);
  for (const name of ['another', 'main']) {
    assert.equal(repo.git('rev-parse', `refs/remotes/origin/${name}`), origin.git('rev-parse', name));
  }
  // gitHeartbeatSource explicitly supplies this refspec, overriding configured exclusions.
  repo.git('fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/heartbeat-*:refs/remotes/origin/heartbeat-*');
  assert.equal(repo.git('rev-parse', ref), origin.git('rev-parse', 'heartbeat-azure'));
});

test('W1-T13852 criterion 3: a healthy clone installs the exclusion without requiring gc.log', t => {
  const repo = gitRepo({ scope: t });
  repo.addRemote('origin', repo.dir);
  const before = repo.git('config', '--get-all', 'remote.origin.fetch');
  probe(repo.dir, source);
  probe(repo.dir, source);
  assert.equal(repo.git('config', '--get-all', 'remote.origin.fetch'), `${before}\n^refs/heads/heartbeat-azure`);
});

function refsSnapshot(dir: string) {
  const result: Record<string, string> = {};
  for (const root of ['refs', 'logs']) {
    for (const file of readdirSync(join(dir, '.git', root), { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const path = join(file.parentPath, file.name);
      if (path.endsWith('/' + ref)) continue;
      result[path] = readFileSync(path).toString('hex');
    }
  }
  return result;
}

test('W1-T13852 criterion 4: unrelated and mixed warnings preserve log, all refs, reflogs and fetch config', t => {
  const repo = staleReflog(t);
  repo.addRemote('origin', repo.dir);
  for (const content of [
    'warning: too many unreachable loose objects; run git prune to remove them.\n',
    `${warning}\nwarning: too many unreachable loose objects\n`,
    "warning: reflog of 'refs/remotes/origin/another' references pruned commits\n",
  ]) {
    const log = join(repo.dir, '.git/gc.log');
    writeFileSync(log, content);
    const refs = repo.git('show-ref');
    const reflog = readFileSync(join(repo.dir, '.git/logs', ref));
    const others = refsSnapshot(repo.dir);
    const config = readFileSync(join(repo.dir, '.git/config'));
    const output = probe(repo.dir, source);
    assert.match(output, /gc_verdict=first-seen/);
    assert.match(output, /gc_repaired=\ngc_disabled_reason=/);
    assert.equal(readFileSync(log, 'utf8'), content);
    assert.equal(repo.git('show-ref'), refs);
    assert.deepEqual(readFileSync(join(repo.dir, '.git/logs', ref)), reflog);
    assert.deepEqual(refsSnapshot(repo.dir), others);
    assert.deepEqual(readFileSync(join(repo.dir, '.git/config')), config);
  }
});

test('W1-T13852 criterion 5: repair preserves other refs and reflogs and a concurrently rewritten log without running maintenance', t => {
  const repo = staleReflog(t);
  repo.git('update-ref', '--create-reflog', 'refs/remotes/origin/another', repo.git('rev-parse', 'HEAD'));
  const before = refsSnapshot(repo.dir);
  const log = join(repo.dir, '.git/gc.log');
  writeFileSync(log, `${warning}\n`);
  const bin = join(repo.dir, 'bin');
  mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const commands = join(repo.dir, 'commands');
  const replacement = 'warning: too many unreachable loose objects\n';
  writeFileSync(join(bin, 'git'), `#!/bin/bash
printf '%s\\n' "$*" >> "$COMMANDS"
"$REAL_GIT" "$@"
status=$?
if [ "$3" = update-ref ]; then printf '%s' "$REPLACEMENT" > "$LOG"; fi
exit "$status"
`);
  chmodSync(join(bin, 'git'), 0o755);
  execFileSync('bash', ['-c', `${repair}\nheal_own_gc_log`], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INSTALL_DIR: repo.dir, REMOTE: 'origin', BRANCH: 'heartbeat-azure', COMMANDS: commands, REAL_GIT: realGit, LOG: log, REPLACEMENT: replacement,
      GIT_OBJECT_DIRECTORY: '/nonexistent-private-store', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/nonexistent-alternate' },
  });
  assert.equal(readFileSync(log, 'utf8'), replacement);
  assert.equal(existsSync(join(repo.dir, '.git/logs', ref)), false);
  assert.deepEqual(refsSnapshot(repo.dir), before);
  const calls = readFileSync(commands, 'utf8').trim().split('\n').map(line => line.split(' ').slice(2).join(' '));
  assert.deepEqual(calls, ['rev-parse --git-path gc.log', `update-ref -d ${ref}`,
    'config --get-all remote.origin.fetch', 'config --add remote.origin.fetch ^refs/heads/heartbeat-azure']);
});
