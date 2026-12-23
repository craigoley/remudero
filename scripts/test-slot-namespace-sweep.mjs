#!/usr/bin/env node
// W1-T15858: free the test slots of containers that are gone, run ON THE HOST (its initial pid namespace), never in a
// container. It adds no release basis beyond sweepEndedNamespaceTestSlots: the namespace proof an initial-namespace
// waiter runs, or, when this user cannot read every /proc entry, a docker census showing the recorded owner container
// no longer exists on this boot. Heartbeat silence alone never releases. Prints one JSON line per slot record.
// W1-T18016: a stuck slot prints as "refused", because the host's cron line keeps only released and refused rows.
import { resolveTestSlotDir, sweepEndedNamespaceTestSlots } from '../src/lib/test-slot.ts';
import { isMainModule, parseArgv } from './lib/argv.mjs';

const HELP = `usage: node --import tsx scripts/test-slot-namespace-sweep.mjs [--slot-dir <dir>]
Default dir: RMD_TEST_SLOT_DIR, else /mnt/scratch/rmd/test-slots. Exits 0 unless the directory cannot be read.`;

/** Run one sweep; returns the JSON rows and the exit status. `seams` reach sweepEndedNamespaceTestSlots's options. */
export function runNamespaceSweep(argv, seams = {}) {
  let values;
  try { ({ values } = parseArgv(argv, { 'slot-dir': { type: 'string' } }, { allowPositionals: false })); }
  catch (error) { return { rows: [{ step: 'test_slot.namespace_sweep', outcome: 'refused', reason: `bad arguments: ${error instanceof Error ? error.message : String(error)}` }], status: 2 }; }
  const dir = values['slot-dir'] ?? resolveTestSlotDir().dir;
  try {
    return { rows: sweepEndedNamespaceTestSlots(dir, seams).map(row => ({ step: 'test_slot.namespace_sweep', dir, ...row,
      ...(row.stuck ? { outcome: 'refused' } : {}) })), status: 0 };
  } catch (error) {
    return { rows: [{ step: 'test_slot.namespace_sweep', dir, outcome: 'refused', reason: `slot directory unreadable: ${String(error)}` }], status: 1 };
  }
}

/** The CLI: prints help, or one JSON line per slot record; returns the exit status. */
export function main(argv, print = line => console.log(line), seams = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { print(HELP); return 0; }
  const { rows, status } = runNamespaceSweep(argv, seams);
  for (const row of rows) print(JSON.stringify(row));
  return status;
}

// diff-cov: process-boundary - direct CLI guard; imported tests cover `main()`, while this wrapper
// only translates its return code into process.exitCode for a real invocation.
if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
