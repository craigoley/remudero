// @source-text-subject: execute the shell repair function independently with real Git.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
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
