#!/usr/bin/env node
// Brings the host's install checkout (<state>/daemon-install) dependencies in line with its lockfile. The watchdog
// fast-forwards that checkout and its fleet cron rows and the Field Trials refresh run code from it, but nothing installed
// there: on 2026-12-08 its node_modules dated from 2026-11-19 under a lockfile that had moved since. The rmd-relaunch tick
// runs this from the daemon's own tree, on the host, after the units converge, only when the hash marker differs. bin/rmd
// runs it with --in-tree on its own tree before a daemon or serve loads any code that needs the new packages (W1-T18440).
// The work is stagedInstall's: the live tree serves until a verified staged tree is swapped in. One JSON line per step.
import { join } from 'node:path';
import { hashInstallInputs } from '../src/lib/install-hash.ts';
import { StagedInstallFailedError, stagedInstall } from '../src/lib/staged-install.ts';
import { isMainModule, parseArgv } from './lib/argv.mjs';

const STEP = 'install_checkout.refresh';
const HELP = `usage: node --import tsx scripts/install-checkout-refresh.mjs --repo <install checkout> [--in-tree]
Runs a staged install when <repo>/node_modules/.rmd-install-hash differs from the package.json + package-lock.json hash.
--in-tree builds the new tree in <repo>/dist, for a checkout that is its own mount.
Exits 0 when the tree matches (noop, refreshed, or a symlinked node_modules left alone), 1 when the install failed and the
old tree was kept, 2 on bad arguments.`;

/** One refresh. `seams.install` replaces stagedInstall (tests); its log lines and the outcome come back as rows. */
export function refreshInstallCheckout(argv, seams = {}) {
  let values;
  try { ({ values } = parseArgv(argv, { repo: { type: 'string' }, 'in-tree': { type: 'boolean' } }, { allowPositionals: false })); }
  catch (error) { return { rows: [{ step: STEP, outcome: 'refused', reason: `bad arguments: ${error instanceof Error ? error.message : String(error)}` }], status: 2 }; }
  const repo = values.repo;
  if (!repo) return { rows: [{ step: STEP, outcome: 'refused', reason: 'bad arguments: --repo is required' }], status: 2 };
  const rows = [];
  const log = (step, extra = {}) => rows.push({ step, ...extra });
  const install = seams.install ?? stagedInstall;
  try {
    const outcome = install(repo, { log, ...(values['in-tree'] ? { stagingRoot: join(repo, 'dist', '.rmd-staged-install') } : {}) });
    rows.push({ step: STEP, repo, outcome, hash: hashInstallInputs(repo) });
    return { rows, status: 0 };
  } catch (error) {
    const reason = error instanceof StagedInstallFailedError ? error.failure.error : String(error instanceof Error ? error.message : error);
    rows.push({ step: STEP, repo, outcome: 'failed', reason: reason.replace(/\s+/g, ' ').slice(0, 512) });
    return { rows, status: 1 };
  }
}

/** The CLI: prints help, or one JSON line per row; returns the exit status. */
export function main(argv, print = line => console.log(line), seams = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { print(HELP); return 0; }
  const { rows, status } = refreshInstallCheckout(argv, seams);
  for (const row of rows) print(JSON.stringify(row));
  return status;
}

// diff-cov: process-boundary - direct CLI guard; imported tests cover `main()`, while this wrapper
// only translates its return code into process.exitCode for a real invocation.
if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
