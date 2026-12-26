/**
 * W1-T13326 — THE MERGE-TIME RATCHET JUDGE COUNTS HERE, IN A WORKER THREAD, NEVER ON THE DAEMON LOOP.
 * The affected-reach gate builds the import graph of the whole merged tree. The caller sends the read
 * inputs as plain data and awaits the verdict. A count that fails is unread, never clean.
 *
 * W1-T19059 — two gates read some 8,000 files, of which a merge changes a handful, and finding each file's imports and
 * copied fixtures again took three quarters of a judgement. Both depend on the file's text alone, so a judgement hands
 * what it found, by the text's sha256, to the next one. The daemon holds it packed, outside its heap, and never opens it.
 * It counts only for the very program that found it (countingProgram), since the verdict decides a merge.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { threadName } from "./thread-names.js";
import { SHARE_ENV, isMainThread, parentPort, workerData, type Worker } from "node:worker_threads";
import { affectedGraphFileParses, graphFactsData, restoreGraphFacts, type GraphFactsData } from "./affected-suites.js";
import { startWorker } from "./child-entry-argv.js";
import { judgeMergedRatchets, judgeWriteOnlyBaseline, mergedRatchetReaders, type FixtureCopyFacts, type MergedRatchetBlobs, type MergedRatchetInputs, type MergedRatchetJudgement,
  type WriteOnlyBaselineInputs, type WriteOnlyBaselineJudgement } from "./merged-ratchet-verdict.js";

const KIND = "remudero-merged-ratchet-judge";
/** W1-T15505: the same thread module runs the write-only ledger step gate on a merged tree. */
const WRITE_ONLY_KIND = "remudero-write-only-baseline-judge";
/** The same thread module scans src/ for the ledger steps it emits, for the judges of a round's own ledger edit. */
const STEP_SCAN_KIND = "remudero-ledger-step-scan";
/** BACKSTOP: the longest one count may take. The largest in-place judgement measured on 2026-11-17 was 23.9 s. */
const MERGED_RATCHET_JUDGE_BOUND_MS = 120_000;

type PlainInputs = Omit<Extract<MergedRatchetInputs, { changed: string[] }>, "readMerged" | "readMain"> & { blobs: MergedRatchetBlobs };
type WorkerInput = { kind: typeof KIND; input: PlainInputs; facts?: Uint8Array } | { kind: typeof WRITE_ONLY_KIND; input: WriteOnlyBaselineInputs }
  | { kind: typeof STEP_SCAN_KIND; sources: LedgerStepSource[] };
export interface LedgerStepSource { path: string; text: string }
/** The steps `sources` emit, and those of them that nothing outside their writers reads. */
export interface LedgerStepScan { emitted: string[]; writeOnly: string[] }
/** `started` comes before the count, so startWorker never takes a count stopped at its bound for a bundle that cannot load. */
type WorkerMessage<T> = { kind: "started" } | { kind: "judgement"; judgement: T } | { kind: "facts"; facts?: Uint8Array; found: number };
export interface RatchetWorkerOptions { workerUrl?: URL; boundMs?: number }

/** What the newest judgement found in the files it read, packed. Undefined until one has answered, and after one that did not. */
let packedFacts: Uint8Array | undefined;
let factsPasses = 0;
let factsFound = 0;

/** W1-T19059: how many judgements said what they read, how many texts the newest of them had to read, and the bytes kept. */
export function mergedRatchetFactsKept(): { passes: number; found: number; bytes: number } {
  return { passes: factsPasses, found: factsFound, bytes: packedFacts?.byteLength ?? 0 };
}

/** One thread per judgement, which exits when it has answered. A worker that throws, exits with no answer or passes its bound reads as unread. */
export function judgeMergedRatchetsInWorker(input: MergedRatchetInputs, options: RatchetWorkerOptions = {}): Promise<MergedRatchetJudgement> {
  // An error or an up-to-date head counts nothing: judged in place.
  if (!("changed" in input)) return Promise.resolve(judgeMergedRatchets(input));
  const unread = (cause: string): MergedRatchetJudgement => judgeMergedRatchets({ error: cause, mainSha: input.mainSha, headSha: input.headSha });
  const { readMerged: _readMerged, readMain: _readMain, blobs, ...rest } = input;
  if (blobs === undefined) return Promise.resolve(unread("the read inputs carry no plain data to send the ratchet worker"));
  return answerFromWorker({ kind: KIND, input: { ...rest, blobs }, facts: packedFacts }, unread, options);
}

/** W1-T15505 — {@link judgeWriteOnlyBaseline} in one such thread, under the same bound; no answer is `cannot-run`. */
export function judgeWriteOnlyBaselineInWorker(input: WriteOnlyBaselineInputs, options: RatchetWorkerOptions = {}): Promise<WriteOnlyBaselineJudgement> {
  return answerFromWorker({ kind: WRITE_ONLY_KIND, input },
    (reason): WriteOnlyBaselineJudgement => ({ verdict: "cannot-run", mainSha: input.mainSha, headSha: input.headSha, reason }), options);
}

/** The gate's own scan of src/ in one such thread: parsing every module held the daemon's loop for 12 s on 2026-12-26.
 *  No answer rejects with its cause, so a caller never reads an unread scan as "no steps". */
export async function scanLedgerStepsInWorker(sources: LedgerStepSource[], options: RatchetWorkerOptions = {}): Promise<LedgerStepScan> {
  const scan = await answerFromWorker<LedgerStepScan | { unread: string }>({ kind: STEP_SCAN_KIND, sources }, (unread) => ({ unread }), options);
  if ("unread" in scan) throw new Error(`the ledger step scan gave no answer: ${scan.unread}`);
  return scan;
}

/** The steps `sources` emit: the scanner a round's ledger judge is given. */
export async function ratchetEmittedSteps(sources: LedgerStepSource[]): Promise<ReadonlySet<string>> {
  return new Set((await scanLedgerStepsInWorker(sources)).emitted);
}

/** The write-only gate is loaded on this thread first and stays loaded: its native parser (@swc/core 1.16.30), loaded
 *  only in a worker, ends the whole process with SIGSEGV when a later worker loads it after that one exits. Every kind
 *  needs it, because a bundled worker loads the parser before it knows its kind. */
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
    let judged = false;
    // Every later call is a no-op: the first answer, exit or bound decides.
    const answer = (judgement: T): void => {
      clearTimeout(timer);
      // No judgement: the next thread starts without the kept facts, in case they are why.
      if (!judged) packedFacts = undefined;
      resolve(judgement);
    };
    const timer = setTimeout(() => {
      answer(unread(`the ratchet worker passed its ${boundMs} ms bound`));
      void thread.terminate();
    }, boundMs);
    thread.on("message", (message: WorkerMessage<T>) => {
      if (message.kind === "judgement") {
        judged = true;
        answer(message.judgement);
      }
      if (message.kind === "facts") {
        packedFacts = message.facts ?? packedFacts;
        factsFound = message.found;
        factsPasses += 1;
      }
    });
    // 'exit' follows 'error' and names the crash.
    thread.on("error", (error) => void (crash = `: ${error.message}`));
    thread.on("exit", (code) => answer(unread(`the ratchet worker exited with code ${code} before it answered${crash}`)));
  });
}

interface JudgeFacts { program: string; graph: GraphFactsData; copies: Array<[key: string, facts: unknown]> }

/** The sha256 of the bundle this thread runs, which holds all the code that finds and counts. A daemon's checkout can move
 *  to a new version while it runs, and its next thread then runs the new code. Undefined for a thread started from source,
 *  whose code lies in many files: it takes no kept facts and leaves none. */
function countingProgram(): string | undefined {
  const file = process.argv[1];
  if ((globalThis as { __rmd_bundled?: boolean }).__rmd_bundled !== true || file === undefined) return undefined;
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** The fixture-copy facts this judgement is given and finds. `kept` is what the next one gets: the facts of the files
 *  this one read, or what it was given when it read none. */
function copyFactsStore(given: JudgeFacts["copies"]): FixtureCopyFacts & { found: () => number; kept: () => JudgeFacts["copies"] } {
  const before = new Map(given);
  const used = new Map<string, unknown>();
  const keys = new Map<string, string>();
  let found = 0;
  const keyOf = (text: string): string => {
    let key = keys.get(text);
    if (key === undefined) keys.set(text, key = createHash("sha256").update(text).digest("base64"));
    return key;
  };
  return {
    get: (text) => {
      const key = keyOf(text);
      const facts = used.get(key) ?? before.get(key);
      if (facts !== undefined) used.set(key, facts);
      return facts;
    },
    set: (text, facts) => {
      found += 1;
      used.set(keyOf(text), facts);
    },
    found: () => found,
    kept: () => (used.size > 0 ? [...used] : given),
  };
}

/** Judges with the facts an earlier thread left, and sends on what this one leaves once the caller has its answer. */
function judgeWithFacts(sent: Extract<WorkerInput, { kind: typeof KIND }>, port: NonNullable<typeof parentPort>): void {
  const program = countingProgram();
  const kept = sent.facts === undefined || program === undefined ? undefined : JSON.parse(inflateRawSync(sent.facts).toString("utf8")) as JudgeFacts;
  const given = kept?.program === program ? kept : undefined;
  restoreGraphFacts(given?.graph ?? []);
  const copyFacts = copyFactsStore(given?.copies ?? []);
  const judgement = judgeMergedRatchets({ ...sent.input, ...mergedRatchetReaders(sent.input.blobs), copyFacts });
  port.postMessage({ kind: "judgement", judgement } satisfies WorkerMessage<MergedRatchetJudgement>);
  const found = affectedGraphFileParses() + copyFacts.found();
  if (found === 0 || program === undefined) {
    port.postMessage({ kind: "facts", found } satisfies WorkerMessage<MergedRatchetJudgement>);
    return;
  }
  // Level 1: this runs on most judgements, and a harder squeeze costs more CPU than the few hundred KB it saves.
  const facts = new Uint8Array(deflateRawSync(JSON.stringify({ program, graph: graphFactsData(), copies: copyFacts.kept() } satisfies JudgeFacts), { level: 1 }));
  port.postMessage({ kind: "facts", facts, found } satisfies WorkerMessage<MergedRatchetJudgement>, [facts.buffer]);
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  const sent = workerData as WorkerInput | undefined;
  const post = (message: WorkerMessage<MergedRatchetJudgement | WriteOnlyBaselineJudgement | LedgerStepScan>): void => port.postMessage(message);
  if (sent?.kind === KIND) {
    post({ kind: "started" });
    judgeWithFacts(sent, port);
  } else if (sent?.kind === WRITE_ONLY_KIND) {
    post({ kind: "started" });
    // A rejection ends the thread, and its exit is the caller's `cannot-run` with this error named.
    void judgeWriteOnlyBaseline(sent.input).then((judgement) => post({ kind: "judgement", judgement }));
  } else if (sent?.kind === STEP_SCAN_KIND) {
    post({ kind: "started" });
    // @ts-expect-error a plain .mjs script with no declaration file. A failed load or scan ends the thread, as above.
    void import("../../scripts/write-only-ledger-step-ratchet.mjs").then(({ scanLedgerSteps }) => {
      const { emitted, writeOnly } = scanLedgerSteps(sent.sources) as { emitted: Map<string, unknown>; writeOnly: string[] };
      post({ kind: "judgement", judgement: { emitted: [...emitted.keys()], writeOnly } });
    });
  }
}
