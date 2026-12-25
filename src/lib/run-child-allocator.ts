// src/lib/run-child-allocator.ts — the C library's memory setting a run child starts with, and only that process.
//
// A run child (the process of one build, review or fix round) reads large files in its setup and then waits for its
// agent. glibc gives a freed block back to the system at once only if the block was mapped on its own, which it does
// from 128 KiB on; a smaller one stays in the process's heap when anything above it is still in use. So the child
// starts with a lower limit. The setting costs a system call per block, so the agent's own commands (tests, compilers)
// must not inherit it: glibc reads the variable only when a program starts, and the child puts the launcher's own value back first.

const TUNABLES = "GLIBC_TUNABLES";
/** Blocks of this many bytes and more are mapped on their own. MEASURED 2026-12-25 (Node 24.24.0, over the host's arena and trim
 *  settings): a waiting build's C heap goes from 91-95 MiB to 40-46, with processor time within the noise between runs. */
const RUN_CHILD_MMAP_THRESHOLD = "glibc.malloc.mmap_threshold=65536";

/** What GLIBC_TUNABLES was before the setting joined it. Set only beside the setting, so the child restores exactly that value. */
const LAUNCHER_TUNABLES_ENV = "RMD_RUN_CHILD_LAUNCHER_TUNABLES";

/** The environment a run child is started with. The setting joins the host's own ones (deploy/resource-policy.sh), so a launcher
 *  that has none, such as one on a Mac or one whose tuning was switched off, adds none; and a limit already set stays. */
export function withRunChildAllocator(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const set = env[TUNABLES];
  if (!set || set.includes("glibc.malloc.mmap_threshold=")) return env;
  return { ...env, [TUNABLES]: `${set}:${RUN_CHILD_MMAP_THRESHOLD}`, [LAUNCHER_TUNABLES_ENV]: set };
}

/** The run child's first act: what it starts from here on runs with the settings the launcher itself had. */
export function forgetRunChildAllocator(env: NodeJS.ProcessEnv = process.env): void {
  const launcher = env[LAUNCHER_TUNABLES_ENV];
  if (launcher === undefined) return;
  env[TUNABLES] = launcher;
  delete env[LAUNCHER_TUNABLES_ENV];
}
