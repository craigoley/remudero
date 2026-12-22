/** W1-T17782: the one test file a CI log says was started and never finished. scripts/pool-run-tally.mjs prints a
 *  `RMD-TEST-FILE-DIAGNOSTIC` line when it starts a file and another when the file's process is done, so a file
 *  whose tests all passed but whose process never exited leaves only the first. */
const DIAGNOSTIC_LINE = /^RMD-TEST-FILE-DIAGNOSTIC (\{.*\})$/;

/** What a shortened log carries instead of the lines it lost. A reader that meets it takes its answer from here. */
const VERDICT_LINE = /^--- test files started and never finished in this job: (\d+) ---$/;

export interface UnfinishedTestFile {
  file: string;
  /** The `dequeued` line itself, for a log tail that would otherwise lose it. */
  line: string;
}

/** Feed it timestamp-free log lines in order. `only()` names a file when exactly one is unfinished in the newest
 *  test run: a job cancelled while several files were still running was cut short, and blames none of them. */
export function unfinishedTestFileReader(): { push(line: string): void; only(): UnfinishedTestFile | undefined; count(): number } {
  let attempt: string | undefined;
  const started = new Map<string, string>();
  /** Set by a verdict line: "one" waits for the file's own line, "done" reads nothing more. */
  let verdict: "one" | "done" | undefined;
  return {
    push(line) {
      if (verdict === "done") return;
      const count = VERDICT_LINE.exec(line)?.[1];
      if (count !== undefined) {
        started.clear();
        verdict = count === "1" ? "one" : "done";
        return;
      }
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
      if (verdict === "one") verdict = "done";
      if (event.phase === "completed") started.delete(event.file);
    },
    only() {
      if (started.size !== 1) return undefined;
      const [[file, line]] = [...started] as [[string, string]];
      return { file, line };
    },
    count() {
      return started.size;
    },
  };
}

/** Keeps the whole log's answer in a shortened one. A region drops lines, so on its own it can lose one of two
 *  running files, or a file's finish, and blame a file the whole log does not. It gains a verdict only then. */
export function unfinishedFileRetention(): { push(line: string): void; wrap(region: string): string } {
  const whole = unfinishedTestFileReader();
  return {
    push(line) {
      whole.push(line);
    },
    wrap(region) {
      const kept = unfinishedTestFileReader();
      for (const line of region.split("\n")) kept.push(line.trim());
      const hung = whole.only();
      if (kept.only()?.file === hung?.file) return region;
      const verdict = `--- test files started and never finished in this job: ${whole.count()} ---`;
      return [verdict, ...(hung ? [hung.line] : []), "", region].join("\n");
    },
  };
}
