// W1-T11850: one author preflight per exact identity at a time. A second run with the same key follows the first one and
// takes its verdict, so two sessions on one commit do not run the same census twice. This is not a cache: a run that starts
// while no leader is live does its own work, whatever an earlier run left behind.
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultIsPidAlive } from '../../src/lib/drain-lock.ts';
import { createOrReadExclusive, defaultGetProcessStartTime, isHolderStale, readFileIfExists, reclaimStaleLock, writeAtomic } from '../../src/lib/fs-race-safe.ts';
import { sameHost } from '../../src/lib/host-identity.ts';
import { runBranchTaskId } from '../../src/lib/remedy-effect.ts';
import { PROOF_CPU_ADMISSION_POLL_MS, sleepSync } from '../../src/lib/test-slot.ts';

/** The verdicts a run that measured can end with; a dry run never leads. */
const TERMINAL_VERDICTS = ['passed', 'failed', 'refused', 'over-capacity'];
/** One poll can catch a leader between its create and its write, or ending between two liveness reads; the next one settles it. */
const UNPROVEN_POLLS = 2;

/** Where this account keeps its records: its own cache directory, never a worktree or a git directory. */
export const defaultAuthorFlightRoot = (home = homedir()) => join(home, '.cache', 'remudero', 'author-single-flight');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** `url` without credentials, with its host lowercased and `.git` stripped. A local path is resolved against `root`. */
export function normalizedRepository(url, root) {
  const bare = (path) => path.replace(/\/+$/, '').replace(/\.git$/, '');
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/]*@)?([^/]*)(.*)$/i.exec(url);
  if (scheme) return `${scheme[1].toLowerCase()}://${scheme[2].toLowerCase()}${bare(scheme[3])}`;
  const scp = /^(?:[^/:]*@)?([^/:]+):(.*)$/.exec(url);
  return scp ? `${scp[1].toLowerCase()}:${bare(scp[2])}` : bare(resolve(root, url));
}

/**
 * The identity two runs must share before one may answer for the other, or `{ unknown: <field> }` when a part cannot be read.
 * `run` is the preflight's own child runner. The field order is fixed, so equal keys are equal bytes.
 */
export function authorFlightKey({ root, headSha, baseSha, dryRun = false, headRef, declaredSha, runtimeProfile, authorProfile, run }) {
  const text = (args) => {
    const result = run('git', args);
    if (result.status !== 0 || result.error || result.signal) throw new Error(`git ${args[0]} failed`);
    return result.stdout.trim();
  };
  const fields = {
    repository: () => {
      const remote = run('git', ['remote', 'get-url', 'origin']);
      if (remote.status === 2 && !remote.error && !remote.signal) return realpathSync(resolve(root, text(['rev-parse', '--git-common-dir'])));
      if (remote.status !== 0 || remote.error || remote.signal || !remote.stdout.trim()) throw new Error('origin is unreadable');
      return normalizedRepository(remote.stdout.trim(), root);
    },
    task: () => runBranchTaskId(headRef ?? '')?.taskId
      ?? (text(['show', '-s', '--format=%(trailers:key=Remudero-Task,key=Task,valueonly)', headSha]).split(/\s+/).filter(Boolean).join(',') || 'none'),
    head: () => headSha,
    base: () => baseSha,
    profile: () => {
      const digest = (path) => (path === undefined ? 'absent' : sha256(readFileSync(resolve(root, path))));
      return { dryRun, headRef: headRef ?? null, headSha: declaredSha ?? null, runtimeProfile: digest(runtimeProfile), authorProfile: digest(authorProfile) };
    },
    toolchain: () => {
      const typescript = JSON.parse(readFileSync(join(root, 'node_modules/typescript/package.json'), 'utf8')).version;
      if (typeof typescript !== 'string') throw new Error('typescript names no version');
      return { node: process.version, platform: process.platform, arch: process.arch,
        packages: sha256(readFileSync(join(root, 'node_modules/.package-lock.json'))), typescript };
    },
  };
  const key = {};
  for (const [field, read] of Object.entries(fields)) {
    try { key[field] = read(); }
    catch (error) { return { unknown: field, detail: String(error?.message ?? error) }; }
  }
  return { key };
}

/** The pid namespace a pid is counted in: a pid read from another one names a different process, or none. */
function readPidNamespace() {
  if (process.platform !== 'linux') return 'host';
  try { return readlinkSync('/proc/self/ns/pid'); }
  catch (error) {
    console.error(`author single flight: the pid namespace is unreadable (${error.code ?? error.message}); no leader can be proven ended`);
    return null;
  }
}

const sameKey = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameLeader = (a, b) => a?.pid === b?.pid && a?.startedAt === b?.startedAt;
const parsed = (raw) => {
  try { return JSON.parse(raw); }
  catch { return null; } // Not JSON names no holder and no verdict: each caller reads null as malformed.
};

/** The leader `raw` names, or null when it is not a whole record of this key. */
function parseLeader(raw, key) {
  const row = parsed(raw);
  const whole = Number.isSafeInteger(row?.pid) && row.pid > 0 && typeof row.host === 'string' && row.host !== '' &&
    typeof row.startedAt === 'string' && Number.isFinite(Date.parse(row.startedAt)) && sameKey(row.key, key);
  return whole ? row : null;
}

/** The finished record of exactly `leader`: absent, consumed, or a problem that must end the follower unmeasured. */
function readTerminal(path, leader, key) {
  let raw;
  try { raw = readFileIfExists(path); }
  catch (error) { return { problem: `terminal-unreadable: ${error.code ?? error.message}` }; }
  if (raw === undefined) return {};
  const row = parsed(raw);
  if (!Number.isSafeInteger(row?.leader?.pid) || typeof row.leader.startedAt !== 'string') return { problem: 'terminal-malformed' };
  if (!leader || !sameLeader(row.leader, leader)) return {}; // An earlier or later run's record says nothing about this leader.
  if (!sameKey(row.key, key)) return { problem: 'terminal-key-mismatch' };
  const whole = TERMINAL_VERDICTS.includes(row.verdict) && Number.isSafeInteger(row.exitCode) && (row.exitCode === 0) === (row.verdict === 'passed') &&
    (typeof row.receiptPath === 'string' || (row.receiptPath === null && row.verdict !== 'passed'));
  return whole ? { terminal: row } : { problem: 'terminal-malformed' };
}

/** `dir` as this account's own 0700 directory, or a thrown reason. A looser one could hold a record another user wrote. */
function ownDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error(`${dir} is not a directory of this account with mode 0700`);
  }
}

/**
 * Join the flight for `key`: lead it, or wait for the run that already leads it. Returns `role: 'leader'`, or
 * `role: 'follower'` with either the leader's `terminal` record or the `reason` nothing was measured.
 * INVARIANT takeover-only-on-proof: a leader is replaced only when its own host, in its own pid namespace, shows the pid
 * dead or reused. Every other doubt (another host, an unreadable start time, a malformed record) is waited out, then
 * reported as not measured. `deadline` (epoch ms) bounds the wait; without one, only a provably live leader is waited for.
 * FALSIFIER: test/ci/an-identical-author-preflight-follows-the-running-one.test.ts.
 */
export function joinAuthorFlight({ recordRoot, key, diagnosticsDir, deadline, onFollow = () => {}, pollMs = PROOF_CPU_ADMISSION_POLL_MS,
  isPidAlive = defaultIsPidAlive, getProcessStartTime = defaultGetProcessStartTime, pidNamespace = readPidNamespace() }) {
  const joinedAt = Date.now(), keyDigest = sha256(JSON.stringify(key)), dir = join(recordRoot, keyDigest);
  const leaderPath = join(dir, 'leader.json'), terminalPath = join(dir, 'terminal.json');
  let followed, takenOverFrom, claim = true, unproven = 0;
  const follower = (outcome) => ({ role: 'follower', keyDigest, leaderPath, leader: followed ?? null, waitedMs: Date.now() - joinedAt, ...outcome });
  /** Whether `leader` is live, has ended, or cannot be judged from here; only the first two are proof. */
  const judge = (leader) => {
    if (!sameHost(leader.host, hostname())) return `leader-unproven: it runs on another host (${leader.host})`;
    if (pidNamespace === null || leader.pidNamespace !== pidNamespace) return 'leader-unproven: its pid belongs to another pid namespace';
    if (isHolderStale(leader, { isPidAlive, getProcessStartTime })) return 'ended';
    return getProcessStartTime(leader.pid) === null ? `leader-unproven: the start time of pid ${leader.pid} is unreadable` : 'live';
  };
  try {
    ownDirectory(recordRoot);
    ownDirectory(dir);
  } catch (error) { return follower({ reason: `record-root-unusable: ${error.message}` }); }
  for (;;) {
    let raw, state;
    try {
      if (claim) {
        const held = createOrReadExclusive(leaderPath, 0o600);
        if (held.created) {
          const leader = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), key, diagnosticsDir, pidNamespace };
          try {
            writeSync(held.fd, JSON.stringify(leader));
            fsyncSync(held.fd);
          } catch (error) {
            rmSync(leaderPath, { force: true }); // Ours by the exclusive create; left behind, it would name no holder for ever.
            throw error;
          } finally { closeSync(held.fd); }
          return { role: 'leader', keyDigest, leaderPath, terminalPath, leader, ...(takenOverFrom ? { takenOverFrom } : {}) };
        }
        raw = held.raw;
        claim = false;
      } else raw = readFileIfExists(leaderPath);
      if (raw === undefined && !followed) { // The only record seen was half-written and is gone: nobody leads.
        claim = true;
        continue;
      }
      // A leader removes its record only after its terminal record is written, so a missing file still names `followed`.
      const seen = raw === undefined ? followed : parseLeader(raw, key);
      if (seen && !sameLeader(seen, followed)) {
        followed = seen;
        onFollow(followed);
      }
      state = seen ? judge(seen) : 'leader-record-malformed';
    } catch (error) { state = `leader-record-unusable: ${error.code ?? error.message}`; }
    // Read after the judgment: a leader that finished and then ended is consumed, never taken over.
    const { terminal, problem } = readTerminal(terminalPath, followed, key);
    if (terminal) return follower({ terminal });
    if (problem) return follower({ reason: problem });
    if (state === 'ended') {
      try {
        // The bytes are judged again under the reclaim: another follower may already hold the record.
        reclaimStaleLock(leaderPath, { parseHolder: (bytes) => ({ leader: parseLeader(bytes, key) }), isStale: (held) => sameLeader(held.leader, followed) });
      } catch (error) { return follower({ reason: `leader-record-unusable: ${error.code ?? error.message}` }); }
      takenOverFrom = { pid: followed.pid, host: followed.host, startedAt: followed.startedAt };
      claim = true;
      continue;
    }
    unproven = state === 'live' ? 0 : unproven + 1;
    const left = deadline === undefined ? Infinity : deadline - Date.now();
    if (left <= 0) return follower({ reason: state === 'live' ? 'leader-still-running at this run\'s deadline' : state });
    if (deadline === undefined && unproven >= UNPROVEN_POLLS) return follower({ reason: state });
    sleepSync(Math.min(pollMs, left));
  }
}

/**
 * Publish a leader's end, then release its record. Only a leader has anything to publish. When the terminal record cannot
 * be written the leader record stays: a follower then waits until this process has provably ended, and measures for itself.
 */
export function finishAuthorFlight(flight, outcome) {
  if (flight?.role !== 'leader') return { written: false, reason: 'this run leads no flight' };
  const { pid, startedAt, key } = flight.leader;
  try {
    writeAtomic(flight.terminalPath, JSON.stringify({ key, leader: { pid, startedAt }, ...outcome }), { mode: 0o600 });
    reclaimStaleLock(flight.leaderPath, { parseHolder: (raw) => ({ leader: parseLeader(raw, key) }), isStale: (held) => sameLeader(held.leader, flight.leader),
      onReclaim: () => {} });
    return { written: true };
  } catch (error) { return { written: false, reason: String(error?.message ?? error) }; }
}
