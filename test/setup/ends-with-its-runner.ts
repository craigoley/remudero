/**
 * W1-T20397: A TEST FILE'S PROGRAM ENDS ITSELF ONCE THE RUNNER THAT STARTED IT HAS GONE.
 *
 * `node --test` ends its file programs when it is asked to stop, but nothing does when it is killed outright (SIGKILL,
 * or a sandbox or terminal that dies with it). A program that waits then waits for ever: on 2026-12-31 an operator's
 * machine held two copies of one test, 91 hours old, with three hours of CPU each.
 *
 * Two looks, neither of which costs a healthy run a process or a thread:
 *  - an unref'd timer, for a test that awaits something;
 *  - `Atomics.wait`, for a test that sleeps and looks again in a synchronous loop, where no timer ever fires.
 * NOT SEEN: a program inside one endless synchronous call, such as a `spawnSync` whose child never ends.
 *
 * INVARIANT only-the-runners-own-program-ends: this acts in the program `node --test` started for one test file and in
 * nothing else. A program that a test starts, detached or not, inherits the environment but does not have the test file
 * as its main module, and a run in one process (`--test-isolation=none`) is the runner itself.
 */
import { isMainThread } from "node:worker_threads";

const LOOK_EVERY_MS = 2_000;

export function isRunnersFileProgram(context = process.env.NODE_TEST_CONTEXT, main = process.argv[1], mainThread = isMainThread): boolean {
  return mainThread && context === "child-v8" && /\.test\.[cm]?[jt]s$/.test(main ?? "");
}

if (isRunnersFileProgram()) {
  // A program whose parent has ended is handed to another one, so its parent's id changes.
  const runner = process.ppid, exit = process.exit.bind(process);
  const look = () => {
    // The exit handlers still run: they remove this program's temporary folders and give its admission back.
    if (process.ppid !== runner) exit(1);
  };
  setInterval(look, LOOK_EVERY_MS).unref();
  const wait = Atomics.wait;
  Atomics.wait = ((...args: Parameters<typeof Atomics.wait>) => {
    const woken = wait(...args);
    look();
    return woken;
  }) as typeof Atomics.wait;
}
