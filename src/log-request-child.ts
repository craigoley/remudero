// W1-T18063: the log request child, started by `logRequestChildRunner`. It reads a list of requests from stdin, folds
// the ledger union once for all of them, prints their answers as one JSON list and ends. It holds no credential, writes nothing, and gives way when memory runs low.
import { readdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { fixedClock } from "./lib/clock.js";
import type { LedgerColdExcluded } from "./lib/ledger-cold-index.js";
import { listedLedgerFiles, openLedgerUnion, rotationStampIso } from "./lib/ledger-union.js";
import { LOG_REQUEST_CHILD_FLAG, LOG_REQUEST_MEMORY_EXIT, LOG_REQUEST_SMALL_STOP_BYTES, LOG_REQUEST_STOP_BYTES, logRequestHeadroom } from "./lib/log-request-answers.js";
import { logRequestFolds, logRequestSteps, parseLogRequest, REPEAT_ERROR_ENDS, type LogRequest, type LogRequestAnswer } from "./lib/log-request.js";
import { publicWords } from "./lib/public-words.js";

const MEMORY_CHECK_MS = 500;

/** BACKSTOP (W1-T19762): how often one read lists the log again. Each pass opens only files that no earlier pass read. */
export const LOG_REQUEST_READ_PASSES = 6;

/** What tells the file now at `path` from another one later put there; `undefined` when there is none. */
function fileAt(path: string): string | undefined {
  const at = statSync(path, { throwIfNoEntry: false });
  return at === undefined ? undefined : `${path} ${at.ino} ${at.size}`;
}

/** The archives beside `stateDir`, by path, each with its {@link fileAt}. */
function archivesNow(stateDir: string): Map<string, string> {
  return new Map(listedLedgerFiles(stateDir, { readdirSync }).rotations.flatMap(({ path }) => {
    const file = fileAt(path);
    return file === undefined ? [] : [[path, file] as const];
  }));
}

/** Every request over the ledger beside `stateDir`, in one pass for all that name their steps. A request that names none (W1-T19735)
 *  gets a pass of its own, because every row it reads is parsed: with the others it would have them parse days of rows. */
export async function answerLogRequests(stateDir: string, requests: readonly LogRequest[], signal?: AbortSignal): Promise<LogRequestAnswer[]> {
  const named = requests.filter((r) => r.steps.length > 0);
  const answers = new Map<LogRequest, LogRequestAnswer>();
  for (const group of [named, ...requests.filter((r) => r.steps.length === 0).map((r) => [r])]) {
    if (group.length === 0) continue;
    (await oneRead(stateDir, group, signal)).forEach((answer, i) => answers.set(group[i]!, answer));
  }
  return requests.map((r) => answers.get(r)!);
}

/**
 * One read for `requests`: archives and the live file, streamed, no row kept.
 * An archive known to hold no row of any request's window stays closed, so a day long ago isn't read up to now.
 *
 * W1-T19762: the log changes under a long read. Compaction merges archives into a new file and removes them, and rotation moves
 * the live file into a new archive. So the read lists the archives again and opens the new ones, until none that it still had
 * to read has gone. The folds skip a line they have seen and take rows in any order, so a merged archive counts nothing twice.
 */
async function oneRead(stateDir: string, requests: readonly LogRequest[], signal?: AbortSignal): Promise<LogRequestAnswer[]> {
  const folds = logRequestFolds(requests, (texts) => publicWords(texts, dirname(fileURLToPath(import.meta.url))));
  const read: string[] = [];
  let unread: string[] = [];
  let cold: LedgerColdExcluded | undefined;
  /** Every archive a pass has listed, and those it read whole or found unreadable where they still are. */
  const listed = new Set<string>();
  const settled = new Set<string>();
  for (let pass = 1; ; pass++) {
    const before = archivesNow(stateDir);
    for (const file of before.values()) listed.add(file);
    // W1-T19763: the union takes a merged archive in by itself and asks here before it opens one, so no later pass reads it again.
    const unsettled = ({ path }: { path: string }): boolean => {
      const file = before.get(path) ?? fileAt(path);
      if (file === undefined) return true;
      before.set(path, file);
      listed.add(file);
      return !settled.has(file);
    };
    const failed: string[] = [];
    for await (const row of openLedgerUnion(stateDir, {
      ...(requests[0]!.steps.length === 0 ? {} : { step: [...new Set(requests.flatMap(logRequestSteps))] }), since: fixedClock(Math.min(...requests.map((r) => r.sinceMs))).iso(), dedupe: false,
      windows: folds.windows, selectRotation: unsettled, includeLive: pass === 1,
      ...(requests.some((r) => r.form === "repeats") ? { stepEnds: REPEAT_ERROR_ENDS } : {}),
      ...(signal === undefined ? {} : { signal }),
      onAcceptedRecord: (accepted, line) => folds.add(accepted, line),
      onSourceRead: ({ path }) => {
        read.push(path);
        const file = before.get(path);
        if (file !== undefined) settled.add(file);
      },
      onUnreadArchive: (path) => { failed.push(path); },
      onUnreadLive: (path) => { unread.push(path); },
      onColdExcluded: (excluded) => { cold = excluded; },
    })) void row;
    const after = archivesNow(stateDir);
    const gone = failed.filter((path) => after.get(path) === undefined || after.get(path) !== before.get(path));
    for (const path of failed) if (!gone.includes(path)) settled.add(before.get(path)!);
    unread = [...unread, ...failed.filter((path) => !gone.includes(path))];
    // The first pass always looks for new files, since a rotation leaves nothing unread behind that would tell of it.
    const more = gone.length > 0 || (pass === 1 && [...after.values()].some((file) => !listed.has(file)));
    if (more && pass < LOG_REQUEST_READ_PASSES) continue;
    unread.push(...gone);
    break;
  }
  // The read goes back as far as its longest request. An archive cut before a shorter one began says nothing about that one.
  return folds.answers(({ sinceMs }) => {
    const cutAt = (path: string): string => rotationStampIso(basename(path)) ?? "";
    const reaches = (path: string): boolean => !(Date.parse(cutAt(path)) < sinceMs);
    const missing = unread.filter(reaches);
    const cuts = missing.map(cutAt).filter((stamp) => stamp !== "").sort();
    return { files: read.filter(reaches).length, unread: missing.length, ...(cuts.length === 0 ? {} : { unreadCuts: [cuts[0]!, cuts.at(-1)!] as const }),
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
