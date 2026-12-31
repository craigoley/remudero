import { existsSync, readFileSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { instanceBoardSnapshotSeed, OPEN_SNAPSHOT_RESAVE_MS } from "./board-snapshot-cache.js";
import { appendLedger } from "./ledger.js";
import { createGithubKeepWarm } from "./github-refresh-pacer.js";
import { readLedgerUnionRawLinesAsync, rotationStatKey, type LedgerCorpusEntry, type LedgerGrepFsDeps, type LedgerUnionRawRead, type LedgerUnionRawReadOptions } from "./ledger-union.js";
import { TASK_STATUSES, type Plan } from "./plan.js";
import {
  buildBatchedGithub, buildLedgerIndex, defaultCreditStorePath, dispatchesWithoutNewOwnedPr, infrastructureRefusal,
  loadCreditStore, orphanedRunIds, PROJECTION_STEP_READS, projectPlan, STATUS_BOARD_MIN_ROTATIONS,
  STATUS_BOARD_WINDOW_MS, type GitHub, type LedgerLines,
} from "./status.js";

type Row = Record<string, unknown>;
type FigureValue = number | string | null;
export interface ReaderFigures {
  dispatchStreaks: Record<string, number>;
  openPrCount?: number;
  queuedTaskCount?: number;
  healthyDeploys: Record<string, string | null>;
}

export interface ReaderAgreementOptions {
  ledgerPath: string;
  runId: string;
  owner?: string;
  repo?: string;
  plan?: Plan;
  openPrCount?: number;
  readJson?: (args: string[]) => Promise<unknown>;
  /** The gateway the independent queue projection reads; omitted, {@link independentQueueGateway}. */
  queueGithub?: () => GitHub;
  boardReader?: () => ReaderFigures | Promise<ReaderFigures>;
  independentReader?: () => ReaderFigures | Promise<ReaderFigures>;
  appendLine?: (path: string, row: Row & { run_id: string; task_id: string; step: string }) => void;
  /** W1-T9981: the board figures' corpus reader; omitted, {@link readBoardLedgerWindow} (W1-T13549), which yields
   *  the loop between slices. A synchronous reader such as {@link readLedgerUnionBounded} is still accepted. */
  boardCorpus?: (path: string, opts: { keep: (line: string) => boolean }) => LedgerLines | Promise<LedgerLines>;
  /** W1-T9981: the independent figures' corpus reader; omitted, {@link readLedgerUnionRawLinesAsync} (W1-T11506),
   *  which yields the loop between slices. A synchronous reader is still accepted. */
  independentCorpus?: (stateDir: string, opts?: LedgerUnionRawReadOptions, fsDeps?: LedgerGrepFsDeps) =>
    LedgerUnionRawRead | Promise<LedgerUnionRawRead>;
}

export interface ReaderDisagreement {
  figure: string;
  subject: string;
  board_value: FigureValue;
  independent_value: FigureValue;
}

function haltedTasks(rows: Row[]): string[] {
  return [...new Set(rows.filter(row => row.step === "dispatch.circuit_broken")
    .map(row => row.task ?? row.task_id).filter((id): id is string => typeof id === "string"))].sort();
}

function deployInstance(row: Row): string {
  return typeof row.instance === "string" ? row.instance : "local";
}

/** W1-T9981: what one reader's pre-parse filter was offered and kept, as the `reader.agreement` row reports it. */
interface ReaderStats { scanned: number; kept: number }

/** W1-T9981: one reader's walk of its window. A figure reads only a few steps and the halted tasks' rows, but the
 *  orphan rule and the plan projection take "now" from the newest `ts` anywhere, so that line is kept as well. */
interface WindowScan {
  scanned: number;
  newestMs?: number;
  newestLine?: string;
  /** The first line the unfiltered parse would have refused. */
  malformed?: unknown;
}

const TS_PREFIX = '{"ts":"';
const token = (value: string): string => JSON.stringify(value);
const FIGURE_STEP_TOKENS = ["dispatch.circuit_broken", "deploy.ok"].map(token);

/** True for a line holding one of `texts`, found in one pass over the line. The check asks this of every line in its
 *  window, and a search per text took most of its time. */
export function holdsAnyOf(texts: readonly string[]): (line: string) => boolean {
  if (texts.length === 0) return () => false; // an empty pattern would match every line
  const pattern = new RegExp(texts.map(text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
  return line => pattern.test(line);
}

/** Notes `line`'s `ts` without parsing a line that leads with it, as every ledger writer's line does. */
function noteLine(scan: WindowScan, line: string): void {
  scan.scanned++;
  const end = line.startsWith(TS_PREFIX) && line.endsWith("}") ? line.indexOf('"', TS_PREFIX.length) : -1;
  let ts: unknown = end > TS_PREFIX.length ? line.slice(TS_PREFIX.length, end) : undefined;
  if (typeof ts !== "string" || ts.includes("\\")) {
    try {
      const row: unknown = JSON.parse(line);
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("independent ledger row is not an object");
      ts = (row as Row).ts;
    } catch (error) {
      // deliberate: the reader throws this once its pass ends, as the unfiltered parse threw on this line.
      scan.malformed ??= error;
      return;
    }
  }
  if (typeof ts !== "string") return;
  const ms = Date.parse(ts);
  if (Number.isFinite(ms) && (scan.newestMs === undefined || ms > scan.newestMs)) {
    scan.newestMs = ms;
    scan.newestLine = line;
  }
}

/** Adds what one archive's lines noted to the window's. */
function noteArchive(scan: WindowScan, archive: WindowScan): void {
  scan.scanned += archive.scanned;
  scan.malformed ??= archive.malformed;
  if (archive.newestMs !== undefined && (scan.newestMs === undefined || archive.newestMs > scan.newestMs)) {
    scan.newestMs = archive.newestMs;
    scan.newestLine = archive.newestLine;
  }
}

/** The first pass: every line is noted, and only the halted set's and the deploys' steps are kept. */
function keepFigureSteps(scan: WindowScan): (line: string) => boolean {
  const named = holdsAnyOf(FIGURE_STEP_TOKENS);
  return line => {
    noteLine(scan, line);
    return named(line);
  };
}

/** A later pass: the lines `named` accepts, or the window's newest-`ts` line. */
function keepNamed(scan: WindowScan, named: (line: string) => boolean): (line: string) => boolean {
  return line => {
    scan.scanned++;
    return line === scan.newestLine || named(line);
  };
}

/** What one reader took from one archive: enough to answer its next read without opening the archive again. */
interface HeldArchive extends WindowScan {
  key: string;
  /** The lines naming one of these were kept, with the archive's newest-`ts` line in its place among them. */
  tokens: ReadonlySet<string>;
  lines: string[];
  newestAt: number;
}

type HeldLines = (entry: LedgerCorpusEntry) => Promise<string[] | undefined>;
interface HeldPass {
  keep: (line: string) => boolean;
  heldLines: HeldLines;
  /** Holds what the read took from each archive it read whole, and lets go of those outside its window. */
  finish: (unread: readonly string[]) => void;
}

/** One reader's archives, held in memory between checks. An archive never changes once written (its size and mtime are
 *  checked all the same), so each is unpacked again only for a token it was not read for. The board's and the
 *  independent reader's are separate, so neither figure rests on what the other one read. */
class HeldArchives {
  private archives = new Map<string, HeldArchive>();
  private tokens: ReadonlySet<string> = new Set(FIGURE_STEP_TOKENS);

  /** Has the archives read from now on held for `tokens` too. A read for other ones still opens what it needs. */
  expect(tokens: readonly string[]): void {
    if (tokens.some(name => !this.tokens.has(name))) this.tokens = new Set([...FIGURE_STEP_TOKENS, ...tokens]);
  }

  /** One read of the window for the lines naming `tokens`. `keep` judges the lines of the live file and the held ones;
   *  an archive being read is judged here, in one look at each line. The `first` read notes the window into `scan`;
   *  a later one also keeps the newest line that the first one noted. */
  pass(scan: WindowScan, tokens: readonly string[], keep: (line: string) => boolean, first: boolean): HeldPass {
    this.expect(tokens);
    const wanted = holdsAnyOf([...this.tokens]);
    const asked = holdsAnyOf(tokens);
    const inWindow = new Map<string, HeldArchive>();
    let reading: HeldArchive | undefined;
    let noted = false;
    const settle = (): void => {
      if (reading === undefined) return;
      if (first) noteArchive(scan, reading);
      else scan.scanned += reading.scanned;
      reading = undefined;
    };
    return {
      keep: line => {
        if (reading === undefined) return keep(line);
        if (noted) reading.scanned++;
        else noteLine(reading, line);
        if (line === reading.newestLine) reading.newestAt = reading.lines.length;
        const newest = !first && line === scan.newestLine;
        if (!wanted(line)) return newest;
        reading.lines.push(line);
        return newest || asked(line);
      },
      heldLines: async entry => {
        settle();
        let key: string;
        try {
          key = rotationStatKey(await stat(entry.path));
        } catch {
          // deliberate: an archive that cannot be statted is left to the read, which reports it unread.
          return undefined;
        }
        const held = this.archives.get(entry.path);
        const same = held?.key === key ? held : undefined;
        if (same && tokens.every(name => same.tokens.has(name))) {
          inWindow.set(entry.path, same);
          scan.scanned += same.scanned - same.lines.length;
          return same.lines;
        }
        // An archive read before for other tokens has its newest line already.
        noted = same !== undefined;
        reading = { ...same, key, tokens: this.tokens, scanned: 0, lines: [], newestAt: 0 };
        inWindow.set(entry.path, reading);
        return undefined;
      },
      finish: unread => {
        settle();
        for (const path of unread) inWindow.delete(path);
        for (const [path, held] of inWindow) {
          // A malformed archive is read again each time, so every check refuses it as this one does.
          if (held.malformed !== undefined) inWindow.delete(path);
          else if (held.newestLine !== undefined && !held.lines.includes(held.newestLine)) {
            held.lines.splice(held.newestAt, 0, held.newestLine);
          }
        }
        this.archives = inWindow;
      },
    };
  }
}

const heldArchives = { board: new Map<string, HeldArchives>(), independent: new Map<string, HeldArchives>() };

function heldBy(reader: keyof typeof heldArchives, ledgerPath: string): HeldArchives {
  let held = heldArchives[reader].get(ledgerPath);
  if (!held) heldArchives[reader].set(ledgerPath, held = new HeldArchives());
  return held;
}

const TASK_ID_SHAPE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/;

/** True for a line naming a plan task as a whole JSON string, as its `task_id` or `task` does. The pattern starts with
 *  the plan's own first segments (`W1`), so the search stops only where an id can begin, not at every quote. */
export function namesPlanTask(plan: Pick<Plan, "tasks">): (line: string) => boolean {
  const ids = new Set(plan.tasks.map(task => task.id).filter(id => TASK_ID_SHAPE.test(id)));
  const other = holdsAnyOf(plan.tasks.map(task => task.id).filter(id => !TASK_ID_SHAPE.test(id)).map(token));
  if (ids.size === 0) return other;
  const heads = new Set([...ids].map(id => id.slice(0, id.indexOf("-"))));
  const taskIdToken = new RegExp(`"((?:${[...heads].join("|")})(?:-[A-Za-z0-9]+)+)"`, "g");
  return line => {
    for (const match of line.matchAll(taskIdToken)) if (ids.has(match[1]!)) return true;
    return other(line);
  };
}

/** W1-T13549: {@link readLedgerUnionBounded}'s window read through {@link readLedgerUnionRawLinesAsync}, which yields
 *  the loop between slices: the live file, then the rotations newest first within {@link STATUS_BOARD_WINDOW_MS}
 *  (at least {@link STATUS_BOARD_MIN_ROTATIONS}), only the lines `keep` accepts, and one copy of a line the live
 *  file shares with an archive. `present` is the live file's existence and `torn` counts the kept lines that do
 *  not parse, as there. An unreadable rotation is skipped, as there; the board does not refuse an incomplete corpus.
 *  A live file that exists but cannot be read throws what reading it throws, as there. Two cases differ from there:
 *  a duplicate is matched on its exact text, not its re-serialised row, and a row that is not an object is dropped. */
export async function readBoardLedgerWindow(path: string, opts: { keep: (line: string) => boolean; held?: HeldPass }): Promise<LedgerLines> {
  const union = await readLedgerUnionRawLinesAsync(dirname(path), {
    liveFirst: true, order: "newest-first", rotationWindowMs: STATUS_BOARD_WINDOW_MS,
    minRotations: STATUS_BOARD_MIN_ROTATIONS, keep: opts.held?.keep ?? opts.keep, heldLines: opts.held?.heldLines,
  });
  opts.held?.finish(union.unread);
  // The union read skips a live file it cannot read; readLedgerUnionBounded threw on it, so the board still does.
  if (union.liveFileRead) await readLiveFile(path);
  const rows: Row[] = [];
  let torn = 0;
  for (const raw of union.rawLines) {
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      // deliberate: a torn line is counted, and boardFigures refuses the read on any torn line.
      torn++;
      continue;
    }
    if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row as Row);
  }
  return Object.assign(rows, { torn, present: union.liveFileRead });
}

/** Reads one byte of `path` off the loop: throws EISDIR, EACCES or ENOENT as a whole-file read of it would. */
async function readLiveFile(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.read(Buffer.alloc(1), 0, 1, 0);
  } finally {
    await handle.close();
  }
}

async function boardFigures(options: ReaderAgreementOptions, stats: ReaderStats): Promise<ReaderFigures> {
  const scan: WindowScan = { scanned: 0 };
  const read = (tokens: string[], keep: (line: string) => boolean): LedgerLines | Promise<LedgerLines> =>
    options.boardCorpus ? options.boardCorpus(options.ledgerPath, { keep }) : readBoardLedgerWindow(options.ledgerPath,
      { keep, held: heldBy("board", options.ledgerPath).pass(scan, tokens, keep, tokens === FIGURE_STEP_TOKENS) });
  const steps = await read(FIGURE_STEP_TOKENS, keepFigureSteps(scan));
  stats.kept += steps.length;
  if (!steps.present || steps.torn || scan.malformed !== undefined) {
    throw new Error("board ledger is missing or contains malformed rows");
  }
  const halted = haltedTasks(steps);
  // Saves the other reader its second read. It still finds the halted tasks itself, and opens the archives for any other.
  heldBy("independent", options.ledgerPath).expect(halted.map(token));
  let dispatchStreaks: Record<string, number> = {};
  if (halted.length > 0) {
    const rows = await read(halted.map(token), keepNamed(scan, holdsAnyOf(halted.map(token))));
    stats.kept += rows.length;
    if (!rows.present || rows.torn) throw new Error("board ledger is missing or contains malformed rows");
    const index = buildLedgerIndex(rows);
    dispatchStreaks = Object.fromEntries(halted.map(id => [id, dispatchesWithoutNewOwnedPr(rows, id, index)]));
  }
  stats.scanned = scan.scanned;
  const healthyDeploys: Record<string, string> = {};
  for (const row of steps) {
    if (row.step !== "deploy.ok" || typeof row.ts !== "string") continue;
    const instance = deployInstance(row);
    if (healthyDeploys[instance] === undefined || row.ts > healthyDeploys[instance]) healthyDeploys[instance] = row.ts;
  }
  const cachePath = join(dirname(options.ledgerPath), "status.json");
  let queuedTaskCount: number | undefined;
  if (existsSync(cachePath)) {
    const cache = JSON.parse(readFileSync(cachePath, "utf8")) as { tasks?: Record<string, { status: string }> };
    if (!cache.tasks || typeof cache.tasks !== "object" || Array.isArray(cache.tasks)) {
      throw new Error("board status cache has no task projection");
    }
    if (!Object.values(cache.tasks).every(task => task && TASK_STATUSES.includes(task.status as typeof TASK_STATUSES[number]))) {
      throw new Error("board status cache has an invalid task status");
    }
    queuedTaskCount = Object.values(cache.tasks).filter(task => task.status === "queued").length;
  }
  let openPrCount = options.openPrCount;
  if (openPrCount === undefined && options.owner && options.repo) {
    const prs = buildBatchedGithub(options.owner, options.repo).listOpenHeadBranches?.();
    if (!prs) throw new Error("board PR reader is unavailable");
    openPrCount = prs.length;
  }
  return { dispatchStreaks, healthyDeploys, openPrCount, queuedTaskCount };
}

// W1-T4841: scan backward from the newest reset; do not call the board's streak reducer.
function independentStreak(rows: Row[], id: string): number {
  const unique = new Map<string, Row>();
  const own = rows.filter(row => row.task_id === id).filter((row, ordinal) => {
    const key = typeof row.ts === "string" && typeof row.run_id === "string"
      ? JSON.stringify([row.ts, row.run_id, row.step]) : String(ordinal);
    if (unique.has(key)) return false;
    unique.set(key, row);
    return true;
  });
  if (own.every(row => typeof row.ts === "string")) own.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const excluded = new Set(own.filter(row => row.step === "verdict" && infrastructureRefusal(row) !== undefined)
    .map(row => row.run_id));
  const orphans = orphanedRunIds(rows, id);
  let count = 0;
  for (let i = own.length - 1; i >= 0; i--) {
    const row = own[i]!;
    if (row.step === "pr.opened" || row.step === "dispatch.breaker_released" || row.step === "verdict.merged" ||
        (row.step === "verdict" && row.verdict === "merged")) break;
    if (row.step === "run.start" && !excluded.has(row.run_id) &&
        !(typeof row.run_id === "string" && orphans.has(row.run_id))) count++;
  }
  return count;
}

const independentQueueGateways = new Map<string, GitHub>();

/** W1-T6246 — the independent queue figure's gateway, one per repository for the process's life. It never spawns gh
 *  on the calling thread: `warm()` walks on a worker and reads serve the facts it last held. A per-pass gateway
 *  was cold every pass, so projectPlan walked GitHub synchronously on the daemon loop (89.6 s, live profile).
 *  W1-T18482: it starts from the instance's snapshot file and then keeps only its own rows. It never shares the board's
 *  copy, which it checks, nor writes the board's file. */
export function independentQueueGateway(owner: string, repo: string): GitHub {
  const key = `${owner}/${repo}`;
  let gateway = independentQueueGateways.get(key);
  if (!gateway) {
    gateway = buildBatchedGithub(owner, repo, {
      offLoop: true, snapshotCache: instanceBoardSnapshotSeed(owner, repo),
      ttlMs: OPEN_SNAPSHOT_RESAVE_MS, prewarmLeadMs: OPEN_SNAPSHOT_RESAVE_MS,
    });
    independentQueueGateways.set(key, gateway);
    const held = gateway;
    // Keep this process-lifetime reader fresh between agreement passes, even with no board viewers.
    createGithubKeepWarm({
      refresh: () => held.warm?.(), telemetry: () => held.warmTelemetry?.(),
      targetFreshnessMs: OPEN_SNAPSHOT_RESAVE_MS,
    }).start();
  }
  return gateway;
}

/** What decides whether the projection calls a task merged: the steps it reads by step, and a correction, which can
 *  refuse a credit. A merged task's status is final, so none of its other rows is read. */
const CREDIT_STEPS: ReadonlySet<unknown> = new Set([...PROJECTION_STEP_READS, "correction.provenance"]);

/** W1-T20441: the lines the projection can look up: a row's own step is one of {@link CREDIT_STEPS}, or its `task_id` or
 *  `task` is one of `tasks`. A line that only mentions one, such as a gardener's report that lists causes and tasks, answers
 *  no lookup. OBSERVED 2026-12-31: such lines were 449 of the 566 MiB the count held at once, 300 of them in 520 reports.
 *  A line that names nothing is never parsed, and one that is no row is kept, so the read still refuses it. */
export function projectionLines(tasks: Plan["tasks"]): (line: string) => boolean {
  const mentions = holdsAnyOf([...CREDIT_STEPS].map(step => token(String(step))));
  const names = namesPlanTask({ tasks });
  const ids: ReadonlySet<unknown> = new Set(tasks.map(task => task.id));
  const looksUp = (row: Row): boolean => CREDIT_STEPS.has(row.step) || ids.has(row.task_id) || ids.has(row.task);
  return line => {
    if (!mentions(line) && !names(line)) return false;
    // The row's own fields come first in nearly every line, so a line that is kept is parsed once, by the read.
    const leading = /[{,]"(\w+)":"([^"\\]*)"/y;
    for (let field = leading.exec(line); field; field = leading.exec(line)) if (looksUp({ [field[1]!]: field[2] })) return true;
    try {
      const row = JSON.parse(line) as Row | null;
      return !row || typeof row !== "object" || Array.isArray(row) || looksUp(row);
    } catch {
      // deliberate: a kept line that does not parse makes the read throw, as it did before this filter.
      return true;
    }
  };
}

/** By ledger, the tasks that the saved credit names and a projection still left unmerged (an override, a revert). */
const refusedCredits = new Map<string, Set<string>>();

/** The plan's queued tasks, from the rows naming a task with no saved credit. Rows of credited tasks are most of the
 *  window. One whose credit the projection refuses has its rows read too, now and by every later check. */
async function projectedQueueCount(
  plan: Plan, ledgerPath: string, github: GitHub,
  readKept: (keep: (line: string) => boolean) => Promise<Row[]>,
): Promise<number> {
  const refused = refusedCredits.get(ledgerPath) ?? new Set<string>();
  refusedCredits.set(ledgerPath, refused);
  const saved = loadCreditStore(defaultCreditStorePath(ledgerPath));
  const credited = new Set(plan.tasks.map(task => task.id)
    .filter(id => !refused.has(id) && (saved[id]?.trailer ?? saved[id]?.["head-branch"]) !== undefined));
  for (;;) {
    const rows = await readKept(projectionLines(plan.tasks.filter(task => !credited.has(task.id))));
    const projections = projectPlan(plan, { ledgerPath, readLedger: () => rows, github, writeCreditStore: () => {} });
    if (github.readFailed?.()) throw new Error("independent queue projection is unavailable");
    const unmerged = [...credited].filter(id => projections.get(id)?.merged !== true);
    if (unmerged.length === 0) {
      return [...projections.values()].reduce((count, task) => count + Number(task.status === "queued"), 0);
    }
    for (const id of unmerged) {
      refused.add(id);
      credited.delete(id);
    }
  }
}

async function independentFigures(options: ReaderAgreementOptions, stats: ReaderStats): Promise<ReaderFigures> {
  const read = options.independentCorpus ?? readLedgerUnionRawLinesAsync;
  const scan: WindowScan = { scanned: 0 };
  // Each pass parses only the lines it kept, and its raw lines are dropped once parsed.
  // With `tokens`, an archive already read for them answers from memory.
  const readRows = async (keep: (line: string) => boolean, tokens?: string[]): Promise<Row[]> => {
    const held = tokens && !options.independentCorpus
      ? heldBy("independent", options.ledgerPath).pass(scan, tokens, keep, tokens === FIGURE_STEP_TOKENS) : undefined;
    const window: LedgerUnionRawReadOptions & { heldLines?: HeldLines } = {
      liveFirst: true, order: "newest-first", rotationWindowMs: STATUS_BOARD_WINDOW_MS,
      minRotations: STATUS_BOARD_MIN_ROTATIONS, refuseIncomplete: true, keep: held?.keep ?? keep, heldLines: held?.heldLines,
    };
    const union = await read(dirname(options.ledgerPath), window);
    held?.finish(union.unread);
    stats.scanned = scan.scanned;
    if (!union.ok || !union.liveFileRead || union.unclassified.length) throw new Error("independent ledger corpus is incomplete");
    if (scan.malformed !== undefined) throw scan.malformed;
    stats.kept += union.rawLines.length;
    return parseInTurns(union.rawLines);
  };
  const steps = await readRows(keepFigureSteps(scan), FIGURE_STEP_TOKENS);
  const halted = haltedTasks(steps);
  const rows = halted.length > 0 ? await readRows(keepNamed(scan, holdsAnyOf(halted.map(token))), halted.map(token)) : [];
  const dispatchStreaks = Object.fromEntries(halted.map(id => [id, independentStreak(rows, id)]));
  const healthyDeploys: Record<string, string> = {};
  const deploys = steps.filter(row => row.step === "deploy.ok" && typeof row.ts === "string")
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  for (const row of deploys) healthyDeploys[deployInstance(row)] ??= row.ts as string;
  let openPrCount: number | undefined;
  if (options.readJson && options.owner && options.repo) {
    const pages = await options.readJson(["api", `repos/${options.owner}/${options.repo}/pulls?state=open&per_page=100`,
      "--paginate", "--slurp"]);
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("independent PR listing is not paginated arrays");
    const numbers = pages.flat().map((pr: { number?: unknown }) => pr?.number);
    if (!numbers.every(number => typeof number === "number" && Number.isInteger(number) && number > 0)) {
      throw new Error("independent PR listing has an invalid PR number");
    }
    openPrCount = new Set(numbers).size;
  }
  let queuedTaskCount: number | undefined;
  if (options.plan && options.owner && options.repo && existsSync(join(dirname(options.ledgerPath), "status.json"))) {
    const github = options.queueGithub?.() ?? independentQueueGateway(options.owner, options.repo);
    github.warm?.();
    // W1-T6246: a cross-check never waits on GitHub. Until the off-loop walk has fresh facts the figure is absent.
    if (github.factsStale?.() !== false) return { dispatchStreaks, healthyDeploys, openPrCount, queuedTaskCount };
    queuedTaskCount = await projectedQueueCount(options.plan, options.ledgerPath, github,
      keep => readRows(keepNamed(scan, keep)));
  }
  return { dispatchStreaks, healthyDeploys, openPrCount, queuedTaskCount };
}

/** Characters parsed between two turns of the loop, a few milliseconds of work. */
const CHARS_PER_TURN = 1 << 18;

/** The rows of `lines` in order. A week of a plan's rows took seconds to parse in one go, and the daemon did nothing else then. */
async function parseInTurns(lines: readonly string[]): Promise<Row[]> {
  const rows: Row[] = [];
  let read = 0;
  for (const raw of lines) {
    const row: unknown = JSON.parse(raw);
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("independent ledger row is not an object");
    rows.push(row as Row);
    read += raw.length;
    if (read >= CHARS_PER_TURN) { read = 0; await turn(); }
  }
  return rows;
}

export async function checkReaderAgreement(options: ReaderAgreementOptions): Promise<ReaderDisagreement[]> {
  const heapUsedBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  const boardStats: ReaderStats | undefined = options.boardReader ? undefined : { scanned: 0, kept: 0 };
  const independentStats: ReaderStats | undefined = options.independentReader ? undefined : { scanned: 0, kept: 0 };
  const board = await (options.boardReader ?? (() => boardFigures(options, boardStats!)))();
  const independent = await (options.independentReader ?? (() => independentFigures(options, independentStats!)))();
  const heapUsedAfter = process.memoryUsage().heapUsed;
  const findings: ReaderDisagreement[] = [];
  const compare = (figure: string, subject: string, a: FigureValue, b: FigureValue): void => {
    if (a !== b) findings.push({ figure, subject, board_value: a, independent_value: b });
  };
  for (const id of [...new Set([...Object.keys(board.dispatchStreaks), ...Object.keys(independent.dispatchStreaks)])].sort()) {
    compare("dispatch_streak", id, board.dispatchStreaks[id] ?? null, independent.dispatchStreaks[id] ?? null);
  }
  if (board.openPrCount !== undefined && independent.openPrCount !== undefined) {
    compare("open_pr_count", "repository", board.openPrCount, independent.openPrCount);
  }
  if (board.queuedTaskCount !== undefined && independent.queuedTaskCount !== undefined) {
    compare("queued_task_count", "repository", board.queuedTaskCount, independent.queuedTaskCount);
  }
  for (const instance of [...new Set([...Object.keys(board.healthyDeploys), ...Object.keys(independent.healthyDeploys)])].sort()) {
    compare("last_healthy_deploy", instance, board.healthyDeploys[instance] ?? null, independent.healthyDeploys[instance] ?? null);
  }
  for (const finding of findings) (options.appendLine ?? appendLedger)(options.ledgerPath, {
    run_id: options.runId, task_id: finding.figure === "dispatch_streak" ? finding.subject : "SWEEP",
    step: "reader.disagreement", reason: "independent readers returned different values", ...finding,
  });
  // W1-T9981: the saving, read live. A check whose readers were both injected read no corpus to report.
  if (boardStats || independentStats) {
    const per = (pick: (stats: ReaderStats) => number) => ({
      ...(boardStats ? { board: pick(boardStats) } : {}), ...(independentStats ? { independent: pick(independentStats) } : {}),
    });
    (options.appendLine ?? appendLedger)(options.ledgerPath, {
      run_id: options.runId, task_id: "SWEEP", step: "reader.agreement",
      queued_figure: board.queuedTaskCount !== undefined && independent.queuedTaskCount !== undefined ? "compared"
        : !options.plan ? "no-plan" : board.queuedTaskCount === undefined ? "no-status-cache" : "stale-facts",
      lines_scanned: per(stats => stats.scanned), rows_kept: per(stats => stats.kept),
      heap_used_before_bytes: heapUsedBefore, heap_used_after_bytes: heapUsedAfter,
      duration_ms: Math.round(performance.now() - started), disagreements: findings.length,
    });
  }
  return findings;
}
