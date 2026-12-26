#!/usr/bin/env node
// scripts/typecheck.mjs — `npm run typecheck`: the full `tsc -p tsconfig.json --noEmit`, incremental against this
// checkout's per-worktree buildinfo and admitted through a host test slot when cold. Same diagnostics and exit code as
// plain tsc; extra argv passes through. src/lib/test-slot.ts imports `.js` specifiers that name `.ts` files, so the
// loader is tsx. `npm run typecheck` passes `--import tsx`; a worker running `node scripts/typecheck.mjs` directly did
// not, and died with ERR_MODULE_NOT_FOUND on `clock.js`. So the script registers tsx itself, which is a no-op twice.
import { register } from "tsx/esm/api";

register();
const { runTypecheck } = await import("../src/lib/typecheck-run.ts");

process.exit(runTypecheck(process.cwd(), process.argv.slice(2).filter((arg) => arg !== "--")));
