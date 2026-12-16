/**
 * W1-T13326 — THE MERGE-TIME RATCHET JUDGE COUNTS HERE, IN A WORKER THREAD, NEVER ON THE DAEMON LOOP.
 * The affected-reach gate builds the import graph of the whole merged tree. The caller sends the read
 * inputs as plain data and awaits the verdict. A count that fails is unread, never clean.
 */
import { threadName } from "./thread-names.js";
import { SHARE_ENV, isMainThread, parentPort, workerData, type Worker } from "node:worker_threads";
import { startWorker } from "./child-entry-argv.js";
import { judgeMergedRatchets, judgeWriteOnlyBaseline, mergedRatchetReaders, type MergedRatchetBlobs, type MergedRatchetInputs, type MergedRatchetJudgement,
  type WriteOnlyBaselineInputs, type WriteOnlyBaselineJudgement } from "./merged-ratchet-verdict.js";

const KIND = "remudero-merged-ratchet-judge";
/** W1-T15505: the same thread module runs the write-only ledger step gate on a merged tree. */
const WRITE_ONLY_KIND = "remudero-write-only-baseline-judge";
/** BACKSTOP: the longest one count may take. The largest in-place judgement measured on 2026-11-17 was 23.9 s. */
const MERGED_RATCHET_JUDGE_BOUND_MS = 120_000;

type PlainInputs = Omit<Extract<MergedRatchetInputs, { changed: string[] }>, "readMerged" | "readMain"> & { blobs: MergedRatchetBlobs };
type WorkerInput = { kind: typeof KIND; input: PlainInputs } | { kind: typeof WRITE_ONLY_KIND; input: WriteOnlyBaselineInputs };
/** `started` comes before the count, so startWorker never takes a count stopped at its bound for a bundle that cannot load. */
type WorkerMessage<T> = { kind: "started" } | { kind: "judgement"; judgement: T };
export interface RatchetWorkerOptions { workerUrl?: URL; boundMs?: number }

/** One thread per judgement, which exits when it has answered. A worker that throws, exits with no answer or passes its bound reads as unread. */
export function judgeMergedRatchetsInWorker(input: MergedRatchetInputs, options: RatchetWorkerOptions = {}): Promise<MergedRatchetJudgement> {
  // An error or an up-to-date head counts nothing: judged in place.
  if (!("changed" in input)) return Promise.resolve(judgeMergedRatchets(input));
  const unread = (cause: string): MergedRatchetJudgement => judgeMergedRatchets({ error: cause, mainSha: input.mainSha, headSha: input.headSha });
  const { readMerged: _readMerged, readMain: _readMain, blobs, ...rest } = input;
  if (blobs === undefined) return Promise.resolve(unread("the read inputs carry no plain data to send the ratchet worker"));
  return answerFromWorker({ kind: KIND, input: { ...rest, blobs } }, unread, options);
}

/** W1-T15505 — {@link judgeWriteOnlyBaseline} in one such thread, under the same bound; no answer is `cannot-run`. */
export function judgeWriteOnlyBaselineInWorker(input: WriteOnlyBaselineInputs, options: RatchetWorkerOptions = {}): Promise<WriteOnlyBaselineJudgement> {
  return answerFromWorker({ kind: WRITE_ONLY_KIND, input },
    (reason): WriteOnlyBaselineJudgement => ({ verdict: "cannot-run", mainSha: input.mainSha, headSha: input.headSha, reason }), options);
}

/** The write-only gate is loaded on this thread first and stays loaded: its native parser (@swc/core 1.16.30), loaded
 *  only in a worker, ends the whole process with SIGSEGV when a later worker loads it after that one exits. Both kinds
 *  need it, because a bundled worker loads the parser before it knows its kind. */
async function answerFromWorker<T>(data: WorkerInput, unread: (cause: string) => T, options: RatchetWorkerOptions): Promise<T> {
  const boundMs = options.boundMs ?? MERGED_RATCHET_JUDGE_BOUND_MS;
  // @ts-expect-error a plain .mjs script with no declaration file. A failed load rejects, which each caller reads as unread.
  await import("../../scripts/write-only-ledger-step-ratchet.mjs");
  return new Promise((resolve) => {
    let thread: Worker;
    try {
      thread = startWorker(import.meta.url, { name: threadName("mergedRatchet"), workerData: data, env: SHARE_ENV }, { override: options.workerUrl });
    } catch (error) {
      // the start failure is the reading: unread with its cause.
      resolve(unread(`the ratchet worker could not start: ${String((error as Error)?.message ?? error)}`));
      return;
    }
    let crash = "";
    // Every later call is a no-op: the first answer, exit or bound decides.
    const answer = (judgement: T): void => {
      clearTimeout(timer);
      resolve(judgement);
    };
    const timer = setTimeout(() => {
      answer(unread(`the ratchet worker passed its ${boundMs} ms bound`));
      void thread.terminate();
    }, boundMs);
    thread.on("message", (message: WorkerMessage<T>) => {
      if (message.kind === "judgement") answer(message.judgement);
    });
    // 'exit' follows 'error' and names the crash.
    thread.on("error", (error) => void (crash = `: ${error.message}`));
    thread.on("exit", (code) => answer(unread(`the ratchet worker exited with code ${code} before it answered${crash}`)));
  });
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  const sent = workerData as WorkerInput | undefined;
  const post = (message: WorkerMessage<MergedRatchetJudgement | WriteOnlyBaselineJudgement>): void => port.postMessage(message);
  if (sent?.kind === KIND) {
    post({ kind: "started" });
    post({ kind: "judgement", judgement: judgeMergedRatchets({ ...sent.input, ...mergedRatchetReaders(sent.input.blobs) }) });
  } else if (sent?.kind === WRITE_ONLY_KIND) {
    post({ kind: "started" });
    // A rejection ends the thread, and its exit is the caller's `cannot-run` with this error named.
    void judgeWriteOnlyBaseline(sent.input).then((judgement) => post({ kind: "judgement", judgement }));
  }
}
