/** W1-T17782: the one test file a CI log says was started and never finished. scripts/pool-run-tally.mjs prints a
 *  `RMD-TEST-FILE-DIAGNOSTIC` line when it starts a file and another when the file's process is done, so a file
 *  whose tests all passed but whose process never exited leaves only the first. */
const DIAGNOSTIC_LINE = /^RMD-TEST-FILE-DIAGNOSTIC (\{.*\})$/;

export interface UnfinishedTestFile {
  file: string;
  /** The `dequeued` line itself, for a log tail that would otherwise lose it. */
  line: string;
}

/** Feed it timestamp-free log lines in order. `only()` names a file when exactly one is unfinished in the newest
 *  test run: a job cancelled while several files were still running was cut short, and blames none of them. */
export function unfinishedTestFileReader(): { push(line: string): void; only(): UnfinishedTestFile | undefined } {
  let attempt: string | undefined;
  const started = new Map<string, string>();
  return {
    push(line) {
      const json = DIAGNOSTIC_LINE.exec(line)?.[1];
      if (json === undefined) return;
      let event: { attemptId?: unknown; phase?: unknown; file?: unknown };
      try {
        event = JSON.parse(json) as typeof event;
      } catch {
        return; // A line cut mid-write names no file and no run, so it changes neither.
      }
      if (typeof event.attemptId !== "string") return;
      if (event.attemptId !== attempt) {
        attempt = event.attemptId;
        started.clear();
      }
      if (typeof event.file !== "string") return;
      if (event.phase === "dequeued") started.set(event.file, line);
      if (event.phase === "completed") started.delete(event.file);
    },
    only() {
      if (started.size !== 1) return undefined;
      const [[file, line]] = [...started] as [[string, string]];
      return { file, line };
    },
  };
}
