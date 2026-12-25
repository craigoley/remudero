/** Materialize the fix worker's existing test-edit permission as exact observed paths. */
export function admittedFixTestPaths(paths: readonly string[], admitTests: boolean | undefined): string[] {
  return admitTests ? paths.filter((path) => path.startsWith("test/") && !path.split("/").includes("..")) : [];
}

/** W1-T19002 (operator-approved one-week trial): the test files a scope refusal quoted that the round's own contract still
 *  does not declare. Only these may be requested as scope; the filing judge and the next review rule on them as before. */
export function scopeRefusedTestPaths(quoted: readonly string[], undeclared: (paths: string[]) => string[]): string[] {
  return undeclared([...new Set(quoted)].filter((path) => path.startsWith("test/")));
}

/** W1-T19002: what a round is told about them. Without it the prompt calls every test edit admitted, so none is requested. */
export function refusedTestScopeNote(paths: readonly string[]): string | undefined {
  return paths.length === 0 ? undefined
    : `Test files refused as outside the task's declared files: ${paths.join(", ")}. The general permission to edit files under ` +
      "test/ does not cure that refusal. For each one: if this task's change makes the test outdated, keep the smallest edit " +
      "that matches the new behaviour and keep every assertion that still applies; otherwise restore its merge-base content " +
      `(delete it if it is new on this head). To keep any of them, report FIX_OUTCOME: NEEDS_SCOPE naming exactly the ones you keep.`;
}
