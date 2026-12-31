/**
 * lib/kept-reads.ts — W1-T18932: WHICH READS ARE STILL IN MEMORY, BY THE FUNCTION THAT ASKED FOR THEM.
 *
 * A waiting async function keeps every local it has, used again or not, so one whole-file read before a long wait stays
 * in memory for that wait. Two such leaks came through shared readers that no holder on the `daemon.memory` row named:
 * the live ledger's readers (W1-T18813) and the plan loader (W1-T18904). Each shared reader now enters its result here.
 *
 * A NAME HERE IS A LEAD, NOT PROOF OF WHO KEEPS THE ROWS. The book holds one small entry per read, never per row. A
 * read that is still alive is named by its reader's CALLER; whoever that caller handed the result to may be the one
 * that keeps it. Nothing reads this book to decide anything.
 *
 * NO WEAK REFERENCE TO A READ ITSELF. Making one keeps its target until the running job ends, so a loop that reads the
 * ledger twenty times in one turn would hold twenty copies of it. The entry hangs on the read instead (a WeakMap), and
 * the book refers weakly to the entry, which dies with the read. An entry knows its items by marks, never by reference.
 *
 * A LEAF: plan.ts and operator-release.ts import it, so it imports no reader. ledger-union.ts, which the host supervisor
 * bundles, does not import it; the daemon hands it this book at boot (`bookRecordReadsWith`).
 */
import { rawCallSites } from "./raw-call-sites.js";

export type KeptReadKind = "live-read" | "record-read" | "plan-read";
/** What a read kept when it returned: entries, and bytes of ledger text where the reader knew them. */
export interface KeptReadSize { entries: number; bytes: number }
export interface KeptRead extends KeptReadSize { readonly kind: KeptReadKind; readonly caller: string; readonly contents?: KeptContents }

/** W1-T19033: how many of a read's items came in with which read, by that read's mark. Reads that share items share marks. */
export type KeptContents = ReadonlyMap<object, number>;
const cameInWith = new WeakMap<object, object>();

/** Counts `items` by the read that first held each. An item no read has held yet gets `mark`; with none, it is skipped. */
export function contentsOf(items: readonly object[], mark?: object): KeptContents {
  const counts = new Map<object, number>();
  for (const item of items) {
    let first = cameInWith.get(item);
    if (first === undefined && mark !== undefined) cameInWith.set(item, first = mark);
    if (first !== undefined) counts.set(first, (counts.get(first) ?? 0) + 1);
  }
  return counts;
}

/** What stands for each task of a plan: its `depends_on` list, which its parse made and every relabelled copy of the task
 *  shares, as a copy shares all its texts. MEASURED 2026-12-25: a copy of all 4,296 tasks of ops' plan takes 2.5 MiB, a parse 36. */
export const taskItems = (tasks: readonly object[]): object[] => tasks.map((task) => (task as { depends_on?: object }).depends_on ?? task);

/** The distinct items of several reads together: of what came in with one read, the most that any of them still has.
 *  Two reads that each kept another part of it read low. */
export function distinctItems(reads: Iterable<KeptContents>): number {
  const most = new Map<object, number>();
  for (const contents of reads) for (const [mark, count] of contents) most.set(mark, Math.max(count, most.get(mark) ?? 0));
  return [...most.values()].reduce((sum, count) => sum + count, 0);
}

const entryOf = new WeakMap<object, KeptRead>();
const book = new Set<WeakRef<KeptRead>>();
const collected = new FinalizationRegistry<WeakRef<KeptRead>>((ref) => void book.delete(ref));

/** Frames read for a caller's name. The deepest reader chain today is five frames. */
const CALLER_FRAMES = 16;

/** The shared readers and the helpers between them: a frame of one of these is never the caller. */
const READERS: ReadonlySet<string> = new Set([
  "readLedgerLines", "parseLedgerContent", "readLedgerSnapshot", "readReleaseLedgerLines", "readRestartHistoryLines",
  "readLedgerUnionRecordsSync", "readLedgerUnionRecordsMemoized", "readLedgerUnionMemoPass",
  "readLedgerUnionBounded", "readLedgerUnionMemoized", "readPass",
  "validatedPlan", "validate", "readMergedPlan", "readMergedPlanReusingParses", "quarantineDuplicates",
  "mergePlanBlobs", "mergePlanBlobsReusingParses", "mergePlanBlobsQuarantiningDuplicates", "loadPlan", "loadPlanAtRef", "loadPlanAtRefAsync", "loadPlanAtRefQuarantiningAsync",
  "loadPlanReusingParses",
  "loadPlanQuarantiningDuplicates", "loadPlanKeepingUnseenDependencies", "reloadPlanKeepingUnseenDependencies",
  "mergeParsedPlanBlobs", "mergeQuarantining", "loadPlanFromYaml", "loadPlanForLayout",
  // Loaders in other modules that hand the plan on as they got it.
  "loadTargetPlanQuarantiningDuplicates", "loadTargetPlanForReload", "loadTargetPlanOrEmptyWhenAbsent", "loadDaemonPlan",
  "load", // `loadDaemonPlan`'s own default loader, a name that says nothing of a caller
  "adopt", "planAtRevisionAsync", "strictPlanOf", "reloadPlanRevisionAsync",
  "syncedPlanFromBlobs", "syncPlanFromOrigin", "syncPlanFromOriginAsync", "syncPlanOrRefuse", "syncPlanOrRefuseAsync",
]);

type Frame = Pick<NodeJS.CallSite, "getFileName" | "getFunctionName">;

/** The first named frame outside node and the readers, marked when only a callback of it asked. With no such frame (a
 *  reader that went on after a wait), the outermost reader's own name. */
export function readCaller(frames: readonly Frame[]): string {
  let reader = "unknown";
  let callback = "";
  for (const frame of frames) {
    if (frame.getFileName()?.startsWith("node:")) continue;
    // A bundle numbers a name it has twice (`runStepsAsync2`).
    const name = (frame.getFunctionName() ?? "").replace(/\d+$/, "");
    if (READERS.has(name)) {
      reader = name;
      callback = "";
    } else if (name === "" || name === "<anonymous>") callback = " (callback)";
    else return `${name}${callback}`;
  }
  return reader;
}

/** Enters `target`, what a shared reader is about to return, and answers it. `items` are its entries, given where reads
 *  can share them. */
export function enterKeptRead<T extends object>(kind: KeptReadKind, target: T, size: KeptReadSize, items?: readonly object[]): T {
  if (size.entries === 0) return target;
  const entry: KeptRead = { kind, caller: readCaller(rawCallSites(CALLER_FRAMES).slice(1)), entries: size.entries, bytes: size.bytes,
    ...(items && { contents: contentsOf(items, {}) }) };
  const ref = new WeakRef<KeptRead>(entry);
  entryOf.set(target, entry);
  book.add(ref);
  collected.register(target, ref);
  return target;
}

/** Every read of `kind` still in memory. */
export function keptReads(kind: KeptReadKind): KeptRead[] {
  const alive: KeptRead[] = [];
  for (const ref of book) {
    const entry = ref.deref();
    if (entry?.kind === kind) alive.push(entry);
  }
  return alive;
}

/** The entry of `target`, when a shared reader handed it out. */
export const keptReadOf = (target: object): KeptRead | undefined => entryOf.get(target);

/** The ledger reads still in memory, summed per kind and caller. */
export function keptLedgerReads(): Array<KeptReadSize & { name: string; kind: KeptReadKind; instances: number }> {
  const byName = new Map<string, KeptReadSize & { name: string; kind: KeptReadKind; instances: number }>();
  for (const kind of ["live-read", "record-read"] as const) {
    for (const { caller, entries, bytes } of keptReads(kind)) {
      const sum = byName.get(`${kind}:${caller}`) ?? { name: caller, kind, instances: 0, entries: 0, bytes: 0 };
      byName.set(`${kind}:${caller}`, { ...sum, instances: sum.instances + 1, entries: sum.entries + entries, bytes: sum.bytes + bytes });
    }
  }
  return [...byName.values()];
}
