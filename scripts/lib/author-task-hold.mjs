// W1-T17941: the author preflight's one line about its own task's hold. A held task's pull request is neither reviewed nor
// merged, and its author used to learn that an hour after opening it. This only prints: it never changes the verdict.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './argv.mjs';

/** BACKSTOP: a warning may not hold the preflight; an unanswered read prints as unread. */
export const AUTHOR_TASK_HOLD_READ_MS = 60_000;

/** The reading of `taskId`'s hold, from a child: the preflight is synchronous and the shared hold reader is not. */
export function readTaskHoldInChild(taskId, headRef, { spawn = spawnSync, script = fileURLToPath(import.meta.url) } = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', script, taskId, headRef ?? ''], { encoding: 'utf8', timeout: AUTHOR_TASK_HOLD_READ_MS });
  try { return JSON.parse(String(child.stdout).trim().split('\n').at(-1)); }
  catch { return { outcome: 'unread', reason: child.error?.message ?? `the hold reader exited ${child.status ?? child.signal}` }; }
}

/** The line to print for the task `taskId` names, or undefined when there is nothing to say. */
export function authorTaskHoldLine(taskId, reading) {
  if (reading.outcome === 'held') return `task hold: WARNING ${taskId} is on hold (dispatch_hold: true), so its pull request is neither ` +
    `reviewed nor merged; remove that line in the task's record when the pull request opens`;
  return reading.outcome === 'clear' ? undefined : `task hold: ${taskId}'s hold could not be read (${reading.reason})`;
}

if (isMainModule(import.meta.url)) {
  const [taskId, headRefName] = process.argv.slice(2);
  const { instanceStateDir } = await import('../../src/lib/feedback.ts');
  const { readTaskDispatchHold } = await import('../../src/lib/task-dispatch-hold.ts');
  const stateDir = instanceStateDir();
  const reading = stateDir === undefined ? { outcome: 'unread', reason: 'this checkout has no instance state dir' }
    : await readTaskDispatchHold(taskId, { stateDir, ...(headRefName ? { headRefName } : {}) });
  console.log(JSON.stringify(reading));
}
