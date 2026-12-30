import { spawn } from 'node:child_process';
import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { resolveReplayLedgerLines } from '../src/lib/ledger-replay.js';

export const arms = ['both', 'node', 'glibc', 'neither'] as const;
type Arm = typeof arms[number];
const self = fileURLToPath(import.meta.url);
export function armEnvironment(arm: Arm, base = process.env) {
  const env = { ...base, NODE_V8_COVERAGE: '', NODE_OPTIONS: (base.NODE_OPTIONS ?? '').replace(/--max[-_]semi[-_]space[-_]size(?:=|\s+)\d+/g, '') };
  const tunables = (base.GLIBC_TUNABLES ?? '').split(':').filter(value => value && !/^glibc\.malloc\.(arena_max|trim_threshold)=/.test(value));
  if (arm === 'both' || arm === 'glibc') tunables.push('glibc.malloc.arena_max=2', 'glibc.malloc.trim_threshold=131072');
  return { ...env, GLIBC_TUNABLES: tunables.join(':') };
}
export function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) throw new Error('No measurements');
  const quantile = (p: number) => {
    const index = (sorted.length - 1) * p, low = Math.floor(index);
    return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
  };
  return { median: quantile(.5), q1: quantile(.25), q3: quantile(.75), iqr: quantile(.75) - quantile(.25), min: sorted[0], max: sorted.at(-1)! };
}
export interface Run {
  type: 'run'; round: number; arm: Arm; rssPeakKiB: number; rssP50KiB: number; wallMs: number; gcPauseMs: number; samples: number; ledgerRows: number;
}
const metrics = ['rssPeakKiB', 'rssP50KiB', 'wallMs', 'gcPauseMs'] as const;
export function summarize(rows: Run[]) {
  const perArm = Object.fromEntries(arms.map(arm => [arm, Object.fromEntries(metrics.map(metric => [metric, distribution(rows.filter(row => row.arm === arm).map(row => row[metric]))]))])) as Record<Arm, Record<typeof metrics[number], ReturnType<typeof distribution>>>;
  const compare = (on: Arm, off: Arm) => metrics.map(metric => {
    const a = perArm[on][metric], b = perArm[off][metric];
    const delta = a.median - b.median;
    const spread = Math.max(a.iqr, b.iqr);
    return { on, off, metric, delta, spread, effect: Math.abs(delta) <= spread ? 0 : Math.sign(delta) };
  });
  const proposal = Object.fromEntries((['node', 'glibc'] as const).map(flag => {
    const comparisons = flag === 'node' ? [...compare('both', 'glibc'), ...compare('node', 'neither')] : [...compare('both', 'node'), ...compare('glibc', 'neither')];
    const effects = comparisons.map(item => item.effect).filter(Boolean);
    const verdict = effects.length && effects.every(effect => effect < 0) ? 'keep' : effects.length && effects.every(effect => effect > 0) ? 'drop' : 'no measured effect';
    return [flag, { verdict, comparisons }];
  }));
  return { type: 'summary', perArm, proposal, audience: 'operator', caveat: 'Proposal only. Conflicting metrics or interactions are inconclusive; no measured effect is not equivalence. RSS is sampled aggregate child RSS; GC is summed V8 traced pauses; native compiler GC is not traced.' };
}
interface Options { rounds: number; out: string; root: string; stateDir: string; project?: string; workers?: number }
export async function benchmark(options: Options) {
  if (!Number.isInteger(options.rounds) || options.rounds < 1) throw new Error('--rounds must be a positive integer');
  const rows: Run[] = [];
  // Exclusive creation prevents an accidental overwrite of prior evidence or a policy file.
  writeFileSync(options.out, '', { flag: 'wx' });
  for (let round = 0; round < options.rounds; round++) {
    for (let offset = 0; offset < arms.length; offset++) {
      const arm = arms[(round + offset) % arms.length];
      const env = armEnvironment(arm);
      const flags = ['--trace-gc-nvp', ...(arm === 'both' || arm === 'node' ? ['--max-semi-space-size=16'] : [])];
      const samples: number[] = [];
      let gcPauseMs = 0;
      let ledgerRows: number | undefined;
      const active = new Set<number>();
      const sample = () => {
        let rss = 0;
        for (const pid of active) {
          try {
            const status = readFileSync(`/proc/${pid}/status`, 'utf8');
            rss += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
        if (rss) samples.push(rss);
      };
      const run = (args: string[]) => new Promise<void>((done, fail) => {
        const child = spawn(process.execPath, [...flags, ...args], { cwd: options.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
        if (child.pid) active.add(child.pid);
        let diagnostic = '';
        const tails = { stdout: '', stderr: '' };
        const collect = (stream: keyof typeof tails, chunk: Buffer) => {
          diagnostic = (diagnostic + chunk).slice(-4096);
          const lines = (tails[stream] + chunk).split('\n');
          tails[stream] = lines.pop()!;
          for (const line of lines) {
            for (const match of line.matchAll(/\bpause=([\d.]+)/g)) gcPauseMs += Number(match[1]);
            if (line.startsWith('{"ledgerRows":')) ledgerRows = JSON.parse(line).ledgerRows;
          }
        };
        child.stdout.on('data', chunk => collect('stdout', chunk));
        child.stderr.on('data', chunk => collect('stderr', chunk));
        child.on('error', fail);
        child.on('close', (code, signal) => {
          if (child.pid) active.delete(child.pid);
          if (code === 0) done(); else fail(new Error(`Workload failed (${code ?? signal}): ${diagnostic}`));
        });
      });
      const start = performance.now();
      const timer = setInterval(sample, 5);
      try {
        await run([resolve(options.root, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', options.project ?? 'tsconfig.json']);
        await run(['--import', 'tsx', self, '--ledger', options.stateDir]);
        // Wait for every worker even if one fails: no orphaned benchmark workload.
        const workers = await Promise.allSettled(Array.from({ length: options.workers ?? 8 }, () => run(['-e', 'const rows=Array.from({length:100000},(_,i)=>({i,text:String(i)})); console.log(rows.length)'])));
        const failure = workers.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      } finally { clearInterval(timer); }
      if (ledgerRows === undefined) throw new Error('Ledger workload returned no row count');
      if (!samples.length) throw new Error('No RSS samples collected; Linux /proc required');
      const row: Run = { type: 'run', round, arm, rssPeakKiB: distribution(samples).max, rssP50KiB: distribution(samples).median, wallMs: performance.now() - start, gcPauseMs, samples: samples.length, ledgerRows };
      rows.push(row);
      appendFileSync(options.out, JSON.stringify(row) + '\n');
    }
  }
  const summary = summarize(rows);
  appendFileSync(options.out, JSON.stringify(summary) + '\n');
  return { rows, summary };
}
if (process.argv[1] && resolve(process.argv[1]) === self) {
  const args = process.argv.slice(2);
  if (args[0] === '--ledger') {
    // Reuse the daemon's audited archive/live union consumer, including its incomplete-read refusal.
    const result = resolveReplayLedgerLines(args[1]);
    if (!result.ok) throw new Error(result.reason);
    console.log(JSON.stringify({ ledgerRows: result.lines.length }));
  } else {
    const values = new Map<string, string>();
    for (let i = 0; i < args.length; i += 2) {
      if (!['--rounds', '--out', '--state-dir'].includes(args[i]) || !args[i + 1]) throw new Error('Usage: --rounds N --out NEW.jsonl --state-dir DAEMON_STATE');
      values.set(args[i], args[i + 1]);
    }
    if (!values.has('--out') || !values.has('--state-dir')) throw new Error('--out and --state-dir are required; run on a fleet host only at operator request');
    await benchmark({ rounds: Number(values.get('--rounds') ?? 4), out: resolve(values.get('--out')!), root: process.cwd(), stateDir: resolve(values.get('--state-dir')!) });
  }
}
