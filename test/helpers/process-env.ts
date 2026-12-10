/**
 * Change `process.env` for one test IN PLACE, and put it back in place when the test ends.
 *
 * Never replace the `process.env` object (by assignment, mock.property or defineProperty): from Node
 * 24.23.0 (nodejs/node#65325, regression nodejs/node#66882) a child process started without an
 * explicit `env` inherits the ORIGINAL environment block, not a reassigned object, so a
 * PATH shim set on the replacement never reaches `gh` or `git`. A restore that reassigns detaches
 * `process.env` for every later test in the file the same way.
 */
import type { TestContext } from "node:test";

const kept = new WeakSet<object>();

/**
 * Restores every key of `process.env` to its value at the FIRST call for this test, in place, when the
 * test ends. Later calls in the same test add no second snapshot, so hook order cannot restore a
 * half-changed env.
 */
export function keepProcessEnv(t: Pick<TestContext, "after">): void {
  if (kept.has(t)) return;
  kept.add(t);
  const saved = { ...process.env };
  t.after(() => restoreProcessEnv(saved));
}

/** Applies `overrides` in place (`undefined` deletes the key) and restores the whole env afterwards. */
export function setProcessEnv(t: Pick<TestContext, "after">, overrides: Record<string, string | undefined>): void {
  keepProcessEnv(t);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Makes `process.env` hold exactly `saved` again, without replacing the object. */
export function restoreProcessEnv(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
}
