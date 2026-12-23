// W1-T18063: the log request child, started by `logRequestChildRunner`. It reads one request from stdin, folds the
// ledger union, prints one JSON answer and ends. It holds no credential, writes nothing, and gives way when memory runs low.
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fixedClock } from "./lib/clock.js";
import { openLedgerUnion } from "./lib/ledger-union.js";
import { LOG_REQUEST_CHILD_FLAG, LOG_REQUEST_MEMORY_EXIT, LOG_REQUEST_STOP_BYTES } from "./lib/log-request-answers.js";
import { logRequestFold, logRequestSteps, parseLogRequest, type LogRequest, type LogRequestAnswer } from "./lib/log-request.js";
import { readMemoryHeadroom } from "./lib/test-slot.js";

const MEMORY_CHECK_MS = 2_000;

/** One request over the ledger beside `stateDir`: archives and the live file, streamed, no row kept. */
export async function answerLogRequest(stateDir: string, request: LogRequest, signal?: AbortSignal): Promise<LogRequestAnswer> {
  const fold = logRequestFold(request);
  const read = { files: 0, unread: 0, coldArchives: 0 };
  for await (const row of openLedgerUnion(stateDir, {
    step: logRequestSteps(request), since: fixedClock(request.sinceMs).iso(), dedupe: false, ...(signal === undefined ? {} : { signal }),
    onAcceptedRecord: (accepted, line) => fold.add(accepted, line),
    onSourceRead: () => { read.files++; },
    onUnreadArchive: () => { read.unread++; },
    onUnreadLive: () => { read.unread++; },
    onColdExcluded: (cold) => { read.coldArchives += cold.count; },
  })) void row;
  return fold.answer(read);
}

export async function logRequestChildMain(stateDir: string, o: { input: Readable; print: (text: string) => Promise<void> | void;
  headroom?: () => number | undefined; checkMs?: number }): Promise<number> {
  const stop = new AbortController();
  let code = 1;
  const lines = createInterface({ input: o.input });
  const first = await new Promise<string | undefined>((resolve) => {
    lines.once("line", resolve);
    lines.once("close", () => { stop.abort(new Error("the daemon that asked has ended")); resolve(undefined); });
  });
  const timer = setInterval(() => {
    const free = (o.headroom ?? readMemoryHeadroom)();
    if (free === undefined || free >= LOG_REQUEST_STOP_BYTES) return;
    code = LOG_REQUEST_MEMORY_EXIT;
    stop.abort(new Error("the host is short of memory"));
  }, o.checkMs ?? MEMORY_CHECK_MS);
  try {
    const parsed = parseLogRequest(JSON.parse(first ?? '""') as string);
    if (!parsed.ok) throw new Error(parsed.why);
    await o.print(JSON.stringify(await answerLogRequest(stateDir, parsed.request, stop.signal)));
    return 0;
  } catch (e) {
    // deliberate: the parent reads the exit code, and the last stderr line as a class.
    process.stderr.write(`${String((e as Error)?.message ?? e)}\n`);
    return code;
  } finally {
    clearInterval(timer);
    lines.close();
  }
}

const [flag, stateDir] = process.argv.slice(2);
if (flag === LOG_REQUEST_CHILD_FLAG && stateDir) {
  void logRequestChildMain(stateDir, { input: process.stdin, print: (text) => new Promise((done) => { process.stdout.write(text, () => done()); }) })
    .then((code) => process.exit(code));
}
