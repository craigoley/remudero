#!/usr/bin/env node
// W1-T15858: free the test slots of containers that are gone, run ON THE HOST (its initial pid namespace), never in a
// container. It adds no release basis beyond sweepEndedNamespaceTestSlots: the namespace proof an initial-namespace
// waiter runs, or, when this user cannot read every /proc entry, a docker census showing the recorded owner container
// no longer exists on this boot. Heartbeat silence alone never releases. Prints one JSON line per slot record.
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
    return { rows: sweepEndedNamespaceTestSlots(dir, seams).map(row => ({ step: 'test_slot.namespace_sweep', dir, ...row })), status: 0 };
  } catch (error) {
    return { rows: [{ step: 'test_slot.namespace_sweep', dir, outcome: 'refused', reason: `slot directory unreadable: ${String(error)}` }], status: 1 };
  }
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) { console.log(HELP); }
  else {
    const { rows, status } = runNamespaceSweep(process.argv.slice(2));
    for (const row of rows) console.log(JSON.stringify(row));
    process.exitCode = status;
  }
}
