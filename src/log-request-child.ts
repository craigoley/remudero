// W1-T18063: the log request child, started by `logRequestChildRunner`. It reads a list of requests from stdin, folds
// selected-step requests together and all-step requests alone, then prints one JSON list. It holds no credential, writes nothing, and gives way when memory runs low.
import { basename } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fixedClock } from "./lib/clock.js";
import type { LedgerColdExcluded } from "./lib/ledger-cold-index.js";
import { openLedgerUnion, rotationStampIso } from "./lib/ledger-union.js";
import { LOG_REQUEST_CHILD_FLAG, LOG_REQUEST_MEMORY_EXIT, LOG_REQUEST_SMALL_STOP_BYTES, LOG_REQUEST_STOP_BYTES, logRequestHeadroom } from "./lib/log-request-answers.js";
import { logRequestFolds, logRequestSteps, parseLogRequest, REPEAT_ERROR_ENDS, type LogRequest, type LogRequestAnswer } from "./lib/log-request.js";

const MEMORY_CHECK_MS = 500;

/** Selected-step requests share one pass over archives and the live file; each all-step request gets its own pass.
 *  An archive known to hold no row of any request's window stays closed, so a day long ago isn't read up to now. */
export async function answerLogRequests(stateDir: string, requests: readonly LogRequest[], signal?: AbortSignal): Promise<LogRequestAnswer[]> {
  const shared = requests.filter((r) => r.steps.length > 0);
  const answers = shared.length === 0 ? [] : await answerLogRequestRead(stateDir, shared, signal);
  const byRequest = new Map(shared.map((r, i) => [r, answers[i]!]));
  for (const request of requests) if (request.steps.length === 0) byRequest.set(request, (await answerLogRequestRead(stateDir, [request], signal))[0]!);
  return requests.map((r) => byRequest.get(r)!);
}

async function answerLogRequestRead(stateDir: string, requests: readonly LogRequest[], signal?: AbortSignal): Promise<LogRequestAnswer[]> {
  const folds = logRequestFolds(requests);
  const read: string[] = [];
  const unread: string[] = [];
  let cold: LedgerColdExcluded | undefined;
  for await (const row of openLedgerUnion(stateDir, {
    ...(requests[0]!.steps.length === 0 ? {} : { step: [...new Set(requests.flatMap(logRequestSteps))] }), since: fixedClock(Math.min(...requests.map((r) => r.sinceMs))).iso(), dedupe: false,
    windows: folds.windows,
    ...(requests.some((r) => r.form === "repeats") ? { stepEnds: REPEAT_ERROR_ENDS } : {}),
    ...(signal === undefined ? {} : { signal }),
    onAcceptedRecord: (accepted, line) => folds.add(accepted, line),
    onSourceRead: ({ path }) => { read.push(path); },
    onUnreadArchive: (path) => { unread.push(path); },
    onUnreadLive: (path) => { unread.push(path); },
    onColdExcluded: (excluded) => { cold = excluded; },
  })) void row;
  // The read goes back as far as its longest request. An archive cut before a shorter one began says nothing about that one.
  return folds.answers(({ sinceMs }) => {
    const reaches = (path: string): boolean => !(Date.parse(rotationStampIso(basename(path)) ?? "") < sinceMs);
    return { files: read.filter(reaches).length, unread: unread.filter(reaches).length,
      coldArchives: cold === undefined || Date.parse(cold.throughTs ?? "") < sinceMs ? 0 : cold.count };
  });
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
    const free = (o.headroom ?? (() => logRequestHeadroom(LOG_REQUEST_SMALL_STOP_BYTES)))();
    if (free === undefined || free >= LOG_REQUEST_STOP_BYTES) return;
    code = LOG_REQUEST_MEMORY_EXIT;
    stop.abort(new Error("the host is short of memory"));
  }, o.checkMs ?? MEMORY_CHECK_MS);
  try {
    const requests = (JSON.parse(first ?? "[]") as string[]).map((text) => {
      const parsed = parseLogRequest(text);
      if (!parsed.ok) throw new Error(parsed.why);
      return parsed.request;
    });
    if (requests.length === 0) throw new Error("no request was given");
    await o.print(JSON.stringify(await answerLogRequests(stateDir, requests, stop.signal)));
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
