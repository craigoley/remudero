/**
 * W1-T18063 — carries log requests and their answers through one branch of the private ops repository.
 *
 * A project thread cannot reach the host, so every ledger question waited for a host session to run a script by hand.
 * A thread now commits `requests/<id>.json` to the `log-requests` branch. The daemon it names marks the request seen,
 * reads the ledger once for all waiting requests of a similar window (W1-T18374), in one low-priority child that is given no
 * credential, and commits every `answers/<id>.md` of that read together. Beside a read of old archives, a second child may
 * answer recent requests (W1-T19006). A request for task ids is reserved on origin instead, before any read (W1-T19739).
 *
 * INVARIANT answers-change-nothing: a pass never posts a status, comment or pull request, never writes any ref but
 * `refs/heads/log-requests` (the ids of a request for ids are reserved by the command the host uses), refuses a destination GitHub does not report private (checked before every write), and
 * never throws into its caller. With it off or failing, the daemon behaves exactly as without it.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { setPriority } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { automationRedactionViolation } from "./automation-action.js";
import { clockFromMillisFn, type Clock } from "./clock.js";
import {
  LOG_REQUEST_MAX_BYTES, LOG_REQUEST_NAME_RULE, logRequestClass, logRequestGuide, parseLogRequest, renderLogAnswer, renderLogRefusal, TASK_ID_REQUEST_FORM, type LogRequest, type LogRequestAnswer,
} from "./log-request.js";
import { privateRecordsDestination, registryInstanceName, type EscalationRegistryRead } from "./plan-destination.js";
import { ghMirrorApi, type GhJsonCall, type MirrorApi } from "./review-reasons-mirror.js";
import {
  liveTaskIdPorts, newTaskIdHolder, parseTaskIdRequest, renderTaskIds, reserveTaskIds, TASK_ID_HOLDER, TASK_ID_LEASE_MS, type TaskIdPorts,
} from "./task-id-request.js";
import { rankTestSlotChildForOutOfMemory, readMemoryRoom, type MemoryRoom } from "./test-slot.js";

type Row = Record<string, unknown>;

/** The one branch a pass reads and writes. */
export const LOG_REQUEST_BRANCH = "log-requests";
/** One row per answered or refused request. */
export const LOG_REQUEST_CLOSED_STEP = "log_request.closed";
/** One row per pass that failed; the request stays open for the next pass. */
export const LOG_REQUEST_PASS_FAILED_STEP = "log_request.pass_failed";
/** What a pass came to: one row for the first pass after a start, for each change, and at least every {@link LOG_REQUEST_TRACE_MS}. */
export const LOG_REQUEST_PASS_STEP = "log_request.pass";
/** One row per clean-up that removed something. */
export const LOG_REQUEST_CLEANED_STEP = "log_request.cleaned";
export const LOG_REQUEST_CHILD_FLAG = "--log-request-child";

const GIB = 1024 ** 3;
/** Free memory a fold needs to start, and what a fold over at most a day needs. Reviews and builds come first. */
export const LOG_REQUEST_START_BYTES = 5 * GIB;
export const LOG_REQUEST_LIGHT_START_BYTES = 3.5 * GIB;
/** A running fold stops itself below this, and its request waits for memory again. */
export const LOG_REQUEST_STOP_BYTES = 3 * GIB;
const DAY_MS = 24 * 60 * 60_000;
/** How far back each shared read goes, in the order the reads run (W1-T18449). A read opens the archives from its oldest `since`
 *  to now, so a recent request must not share one with a day from last month. A day of slack covers a request that has waited. */
const READ_REACHES_MS = [2 * DAY_MS, 8 * DAY_MS, Infinity] as const;
export const LOG_REQUEST_CHILD_HEAP_MB = 1_024;

const MIB = 1024 ** 2;
/** A container under this limit can never show the free memory a large one must, so it is judged by what one read can use (W1-T18390). */
export const LOG_REQUEST_SMALL_CONTAINER_BYTES = 8 * GIB;
export const LOG_REQUEST_SMALL_HEAP_MB = 512;
/** The most a read holds under that heap. MEASURED 2026-12-23: 646 MiB with the heap full, 327 MiB for a real read of 403,000 rows. */
export const LOG_REQUEST_SMALL_MOST_BYTES = 768 * MIB;
/** What a small container keeps free beside a running read; the read stops itself below it. */
export const LOG_REQUEST_SMALL_STOP_BYTES = 384 * MIB;
/** So even a read at its most leaves the container that reserve. */
export const LOG_REQUEST_SMALL_START_BYTES = LOG_REQUEST_SMALL_MOST_BYTES + LOG_REQUEST_SMALL_STOP_BYTES;

const isSmall = (room: MemoryRoom): boolean => room.container !== undefined && room.container.limit < LOG_REQUEST_SMALL_CONTAINER_BYTES;

/**
 * The free memory a read is judged by: the smaller of the host's and the container's. In a small container that has
 * `smallNeeds` bytes left the container has no say, and the host's reading decides as everywhere else.
 */
export function logRequestHeadroom(smallNeeds: number, room: MemoryRoom = readMemoryRoom()): number | undefined {
  if (room.container === undefined || (isSmall(room) && room.container.free >= smallNeeds)) return room.host;
  return Math.min(room.host ?? Infinity, room.container.free);
}
/** The child's exit code when it stopped to give memory back. */
export const LOG_REQUEST_MEMORY_EXIT = 75;
/** How often the branch head is read. */
export const LOG_REQUEST_POLL_MS = 120_000;
/** The longest a daemon that looks for requests stays without a row, so a longer silence means that it doesn't look. */
export const LOG_REQUEST_TRACE_MS = 60 * 60_000;
/** Daemon restarts end a fold; a request that has been cut off this often is too long to finish between two. */
export const LOG_REQUEST_ATTEMPTS = 3;
/** How long a request for another instance may stay unseen before the core daemon says that nobody took it. */
export const LOG_REQUEST_UNSEEN_MS = 60 * 60_000;

/**
 * How long an answered request stays on the branch. PRIMARY CONTROL (W1-T18596): the branch grew by 1,300 files a day, and once
 * GitHub cuts its listing short no daemon can read a request. A removed page stays in the branch's history.
 */
export const LOG_REQUEST_KEPT_MS = 7 * DAY_MS;
/** How often the core daemon looks for answers older than that. */
export const LOG_REQUEST_CLEAN_MS = 6 * 60 * 60_000;

export type LogRequestRun = { outcome: "answered"; answers: LogRequestAnswer[] } | { outcome: "memory" } | { outcome: "failed"; why: string };

export interface LogRequestPorts {
  destination: () => { owner: string; repo: string } | { off: string };
  api: MirrorApi;
  /** The names this daemon answers to; the first is the one it signs with. */
  instance: readonly string[];
  /** True on the core daemon, which closes requests that no daemon can take. */
  primary: boolean;
  headroom: () => number | undefined;
  /** Resolves after `ms`; it sets how often a long read looks for short requests beside it. */
  sleep?: (ms: number) => Promise<void>;
  /** One read of the ledger for all of `requestTexts`; the answers come back in their order. */
  run: (requestTexts: readonly string[]) => Promise<LogRequestRun>;
  /** Reserves task ids on origin. Only the core daemon has it, because the ids are core's. */
  taskIds?: TaskIdPorts;
  log: (step: string, extra: Row) => void;
  clock: Clock;
}

/** The names a daemon for `repo` answers to: `remudero` is also `core`, `remudero-site` is also `site`, and any is also what the registry calls it. */
export function logRequestInstanceNames(repo: string, registered?: string): string[] {
  const name = repo.toLowerCase();
  const names = name === "remudero" ? ["core", name] : name.startsWith("remudero-") ? [name.slice("remudero-".length), name] : [name];
  return registered === undefined ? names : [...new Set([...names, registered.toLowerCase()])];
}

const blobSha = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
const errorText = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 2_000);
/** Any file under requests/, so a name nobody can read is told so instead of being passed over. */
const REQUEST_PATH = /^requests\/(.+?)(\.json)?$/s;
const ANSWER_PATH = /^answers\/(.+)\.md$/s;
const REQUEST_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{2,99}$/;
const requestPaths = (id: string): string[] => [`requests/${id}.json`, `requests/${id}`];
const seenPath = (id: string): string => `seen/${id}.json`;
const answerPath = (id: string): string => `answers/${id}.md`;

/** One request by its name, more by their number. */
const named = (requests: ReadonlyArray<{ id: string }>): string => (requests.length === 1 ? requests[0]!.id : `${requests.length} requests`);

interface TreeEntry { sha: string; size: number }
type SeenState = "new" | "waiting for memory" | "running" | "waiting for a smaller read";
interface Seen { state: SeenState; attempts: number }
/** The marker of a request for ids. Its holder is on the branch before the first id is reserved, so no reserved id is ever without an owner. */
interface IdMark { instance: string; state: "reserving" | "waiting to try again"; attempts: number; at: string; holder: string }
function readIdMark(text: string): IdMark | "damaged" {
  try {
    const mark = JSON.parse(text) as IdMark | null;
    return mark !== null && TASK_ID_HOLDER.test(mark.holder) && Number.isSafeInteger(mark.attempts) && Number.isFinite(Date.parse(mark.at)) ? mark : "damaged";
  } catch {
    return "damaged"; // deliberate: the request is refused by name; guessing a holder could hide ids that are already held.
  }
}
interface OpenRequest { id: string; text: string; request: LogRequest; seen: Seen }

/** The branch as one pass uses it. Every write re-reads the head, so it never undoes a commit made meanwhile. */
export function logRequestBranch(ports: Pick<LogRequestPorts, "api">, destination: { owner: string; repo: string }) {
  const repo = `repos/${destination.owner}/${destination.repo}`;
  const head = async (): Promise<string | undefined> => {
    try {
      const ref = await ports.api(["api", `${repo}/git/ref/heads/${LOG_REQUEST_BRANCH}`]) as { object?: { sha?: unknown } };
      if (typeof ref?.object?.sha !== "string") throw new Error(`the ${LOG_REQUEST_BRANCH} ref names no commit`);
      return ref.object.sha;
    } catch (e) {
      // deliberate: only a missing branch means "create it"; any other failure ends the pass.
      if (/\b404\b|not found/i.test(errorText(e))) return undefined;
      throw e;
    }
  };
  const files = async (commit: string): Promise<Map<string, TreeEntry>> => {
    const at = await ports.api(["api", `${repo}/git/commits/${commit}`]) as { tree?: { sha?: unknown } };
    const listed = await ports.api(["api", `${repo}/git/trees/${String(at?.tree?.sha)}?recursive=1`]) as { tree?: Array<Row>; truncated?: unknown };
    if (!Array.isArray(listed.tree) || listed.truncated === true) throw new Error(`the ${LOG_REQUEST_BRANCH} tree could not be listed whole`);
    return new Map(listed.tree.filter((e) => e.type === "blob").map((e) => [String(e.path), { sha: String(e.sha), size: Number(e.size) }]));
  };
  const text = async (entry: TreeEntry): Promise<string> => {
    const blob = await ports.api(["api", `${repo}/git/blobs/${entry.sha}`]) as { content?: unknown };
    if (typeof blob?.content !== "string") throw new Error("a request file could not be read");
    return Buffer.from(blob.content, "base64").toString("utf8");
  };
  /** The newest commit of the branch that is at least as old as `at`. */
  const commitBefore = async (at: string): Promise<string | undefined> => {
    const listed = await ports.api(["api", `${repo}/commits?sha=${LOG_REQUEST_BRANCH}&until=${at}&per_page=1`]) as Array<{ sha?: unknown }>;
    if (!Array.isArray(listed)) throw new Error(`the ${LOG_REQUEST_BRANCH} history could not be read`);
    return listed[0] === undefined ? undefined : String(listed[0].sha);
  };
  /**
   * Writes each file, or removes it when its content is null. With `unless`, it is a compare-and-set: the check sees the files of the
   * very head the commit is built on, and a head that moved meanwhile is checked again. Undefined means that it held the write back.
   */
  async function write(message: string, changes: Record<string, string | null>): Promise<string>;
  async function write(message: string, changes: Record<string, string | null>, unless: (now: Map<string, TreeEntry>) => boolean): Promise<string | undefined>;
  async function write(message: string, changes: Record<string, string | null>, unless?: (now: Map<string, TreeEntry>) => boolean): Promise<string | undefined> {
    const meta = await ports.api(["api", repo]) as Row;
    if (meta?.private !== true || (meta.visibility !== undefined && meta.visibility !== "private")) {
      throw new Error(`refused: GitHub does not report ${destination.owner}/${destination.repo} private`);
    }
    for (let tries = 1; ; tries++) {
      const parent = await head();
      if (unless?.(parent === undefined ? new Map() : await files(parent)) === true) return undefined;
      const base = parent === undefined ? undefined : await ports.api(["api", `${repo}/git/commits/${parent}`]) as { tree?: { sha?: unknown } };
      const tree = await ports.api(["api", "--method", "POST", `${repo}/git/trees`, "--input", "-"], {
        ...(base === undefined ? {} : { base_tree: base.tree?.sha }),
        tree: Object.entries(changes).map(([path, content]) => ({ path, mode: "100644", type: "blob", ...(content === null ? { sha: null } : { content }) })),
      }) as { sha?: unknown };
      const commit = await ports.api(["api", "--method", "POST", `${repo}/git/commits`, "--input", "-"],
        { message, tree: tree?.sha, parents: parent === undefined ? [] : [parent] }) as { sha?: unknown };
      if (typeof commit?.sha !== "string") throw new Error("the commit write returned no sha");
      try {
        await ports.api(parent === undefined
          ? ["api", "--method", "POST", `${repo}/git/refs`, "-f", `ref=refs/heads/${LOG_REQUEST_BRANCH}`, "-f", `sha=${commit.sha}`]
          : ["api", "--method", "PATCH", `${repo}/git/refs/heads/${LOG_REQUEST_BRANCH}`, "-f", `sha=${commit.sha}`, "-F", "force=false"]);
        return commit.sha;
      } catch (e) {
        // GitHub can report a competing ref update as a generic 422. Rebuild from the current head at most twice.
        const error = errorText(e);
        const updateRefused = parent !== undefined && /Reference cannot be updated \(HTTP 422\)/i.test(error);
        if (tries === 3 || (!updateRefused && !/fast forward|already exists/i.test(error))) throw e;
      }
    }
  }
  return { head, files, text, commitBefore, write };
}

export type LogRequestPassResult = { state: "off" | "idle" | "waiting" | "failed"; why?: string } | { state: "closed"; answered: string[]; refused: string[] };

/**
 * One daemon's pass over the branch. It holds the last branch head it found nothing to do
 * at, so an unchanged branch costs one read every {@link LOG_REQUEST_POLL_MS}. Never throws.
 */
export function createLogRequestPass(ports: LogRequestPorts): () => Promise<LogRequestPassResult> {
  let lastPollMs = -Infinity;
  let lastCleanMs = -Infinity;
  let settledHead: string | undefined;
  /** When this daemon first saw each open request. */
  const firstSeenMs = new Map<string, number>();
  /** How many requests the next read of a window length takes, after one was stopped. */
  const takeNext = new Map<number, number>();
  /** The last {@link LOG_REQUEST_PASS_STEP} row, and when it was written. */
  let traced = "";
  let tracedAtMs = -Infinity;
  /** Closed requests have rows of their own, and a failed pass has one each time; those two only end the silence. */
  const trace = (result: LogRequestPassResult): LogRequestPassResult => {
    const row = { state: result.state, open: firstSeenMs.size, ...("why" in result ? { why: result.why } : {}) };
    const text = JSON.stringify(row);
    if (text !== traced || ports.clock.now() - tracedAtMs >= LOG_REQUEST_TRACE_MS) {
      if (result.state !== "closed" && result.state !== "failed") ports.log(LOG_REQUEST_PASS_STEP, { ...row, instance: ports.instance[0] });
      traced = text;
      tracedAtMs = ports.clock.now();
    }
    return result;
  };

  /** `busy` holds the requests of a read that is still running; a pass beside it leaves them alone. Beside a long read it answers
   *  short requests, and beside a short one (`idsOnly`) only requests for task ids. */
  const pass = async (busy: ReadonlySet<string> = new Set(), idsOnly = false): Promise<LogRequestPassResult> => {
    const destination = ports.destination();
    if ("off" in destination) return { state: "off", why: destination.off };
    const branch = logRequestBranch(ports, destination);
    const head = await branch.head();
    if (head !== undefined && head === settledHead) return { state: "idle" };
    const guide = logRequestGuide();
    const files = head === undefined ? new Map<string, TreeEntry>() : await branch.files(head);
    if (ports.primary && files.get("README.md")?.sha !== blobSha(guide)) await branch.write("log-requests: write the guide (W1-T18063)", { "README.md": guide });

    const answered: string[] = [];
    const refused: string[] = [];
    /** Closes requests in one commit: a page and one row for each. */
    const close = async (pages: ReadonlyArray<{ id: string; page: string; why?: string; extra?: Row }>): Promise<void> => {
      if (pages.length === 0) return;
      const verb = pages.every((p) => p.why !== undefined) ? "refuse" : "answer";
      const commit = await branch.write(`log-requests: ${verb} ${named(pages)}`, Object.fromEntries(pages.map((p) => [answerPath(p.id), p.page])));
      for (const { id, why, extra } of pages) {
        (why === undefined ? answered : refused).push(id);
        ports.log(LOG_REQUEST_CLOSED_STEP, { request: id, outcome: why === undefined ? "answered" : "refused", instance: ports.instance[0], commit,
          ...(why === undefined ? {} : { why }), ...extra });
      }
    };
    const refusal = (id: string, why: string) => ({ id, why, page: renderLogRefusal(id, why, ports.clock.iso()) });

    /** Files under requests/ that no daemon can take. Only core answers them, since the name says nothing about whose they are. */
    const unreadable: string[] = [];
    const open = new Map([...files].sort((a, b) => a[0].localeCompare(b[0])).flatMap(([path, entry]) => {
      const [, id, json] = REQUEST_PATH.exec(path) ?? [];
      if (id === undefined || files.has(answerPath(id))) return [];
      const readable = json !== undefined && REQUEST_NAME.test(id);
      if (!readable && ports.primary) unreadable.push(id);
      return readable ? [[id, entry] as const] : [];
    }));
    for (const id of firstSeenMs.keys()) if (!open.has(id)) firstSeenMs.delete(id);
    for (const id of open.keys()) if (!firstSeenMs.has(id)) firstSeenMs.set(id, ports.clock.now());

    let waiting = false;
    const refusals = unreadable.map((id) => refusal(id, `this file name cannot be used: ${LOG_REQUEST_NAME_RULE}`));
    const mine: OpenRequest[] = [];
    for (const [id, since] of firstSeenMs) {
      if (busy.has(id)) continue;
      const entry = open.get(id)!;
      const oversized = entry.size > LOG_REQUEST_MAX_BYTES;
      const text = oversized ? "" : await branch.text(entry);
      const ids = ports.taskIds === undefined ? undefined : parseTaskIdRequest(text, ports.instance);
      if (ids !== undefined) {
        if (!ids.ok) refusals.push(refusal(id, ids.why));
        else if (!(await giveTaskIds(ports.taskIds!, id, ids.count, files.get(seenPath(id))))) waiting = true;
        continue;
      }
      const parsed = oversized ? { ok: false as const, why: `the request is larger than ${LOG_REQUEST_MAX_BYTES} bytes` } : parseLogRequest(text);
      const instance = parsed.ok ? parsed.request.instance : "instance" in parsed ? parsed.instance : undefined;
      if (instance !== undefined && !ports.instance.includes(instance)) {
        if (!ports.primary || files.has(seenPath(id))) continue;
        if (ports.clock.now() - since >= LOG_REQUEST_UNSEEN_MS) refusals.push(refusal(id, `no daemon answers for "${instance}": it is not running, it is parked, or no instance has that name`));
        else waiting = true;
        continue;
      }
      if (!parsed.ok) {
        if (instance !== undefined || ports.primary) refusals.push(refusal(id, parsed.why));
        continue;
      }
      const mark = files.get(seenPath(id));
      const markText = mark === undefined ? undefined : await branch.text(mark);
      let seen: Seen;
      try {
        seen = markText === undefined ? { state: "new", attempts: 0 } : JSON.parse(markText) as Seen;
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        refusals.push(refusal(id, "the seen marker is not valid JSON; submit a new request"));
        continue;
      }
      if (seen === null || typeof seen !== "object" || !["new", "waiting for memory", "running", "waiting for a smaller read"].includes(seen.state)
        || !Number.isSafeInteger(seen.attempts) || seen.attempts < 0) {
        refusals.push(refusal(id, "the seen marker has no valid state and attempt count; submit a new request"));
        continue;
      }
      if (seen.attempts >= LOG_REQUEST_ATTEMPTS) refusals.push(refusal(id, `the read was cut off ${seen.attempts} times by a daemon restart; ask for a shorter window or fewer steps`));
      else mine.push({ id, text, request: parsed.request, seen });
    }
    await close(refusals);
    const now = ports.clock.now();
    const reachMs = ({ request }: OpenRequest): number => now - request.sinceMs;
    const isLight = ({ request }: OpenRequest): boolean => (request.untilMs ?? now) - request.sinceMs <= DAY_MS;
    if (idsOnly && mine.length > 0) waiting = true;
    for (const [at, furthest] of idsOnly ? [] : READ_REACHES_MS.entries()) {
      const group = mine.filter((r) => reachMs(r) <= furthest && reachMs(r) > (READ_REACHES_MS[at - 1] ?? -Infinity))
        .sort((a, b) => b.request.sinceMs - a.request.sinceMs);
      if (group.length > 0 && ((busy.size > 0 && at > 0) || !(await readTogether(group, furthest)))) waiting = true;
    }
    if (answered.length + refused.length > 0) return { state: "closed", answered, refused };
    settledHead = waiting ? undefined : head;
    return { state: waiting ? "waiting" : "idle" };

    /**
     * Reserves the ids of one request and answers it. The marker is claimed first, so of two daemons that overlap in a restart only one
     * goes on, and a daemon that ended in between is followed by one that finds the ids it left. False while the request still waits.
     */
    async function giveTaskIds(taskIds: TaskIdPorts, id: string, count: number, marker: TreeEntry | undefined): Promise<boolean> {
      const was = marker === undefined ? undefined : readIdMark(await branch.text(marker));
      if (was === "damaged") {
        await close([refusal(id, "the seen marker of this request is damaged; submit a new request")]);
        return true;
      }
      if (was?.state === "reserving" && ports.clock.now() - Date.parse(was.at) < TASK_ID_LEASE_MS) return false;
      const holder = was?.holder ?? newTaskIdHolder();
      const attempts = (was?.attempts ?? 0) + 1;
      const note = (state: IdMark["state"]): string => `${JSON.stringify({ instance: ports.instance[0]!, state, attempts, at: ports.clock.iso(), holder } satisfies IdMark)}\n`;
      const claim = note("reserving");
      if (await branch.write(`log-requests: ${id} is reserving`, { [seenPath(id)]: claim },
        (now) => now.get(seenPath(id))?.sha !== marker?.sha || now.has(answerPath(id))) === undefined) return false;
      const lost = (now: Map<string, TreeEntry>): boolean => now.get(seenPath(id))?.sha !== blobSha(claim) || now.has(answerPath(id));
      let ids: string[] = [];
      let found = 0;
      let why: string | undefined;
      try {
        ({ ids, found, why } = await reserveTaskIds(taskIds, { holder, count, retry: was !== undefined, mayReserve: attempts <= LOG_REQUEST_ATTEMPTS }));
      } catch (e) {
        // deliberate: origin did not answer, so nothing is known about what is held; the next try looks again.
        why = errorText(e);
      }
      if (ids.length < count && attempts <= LOG_REQUEST_ATTEMPTS) {
        ports.log(LOG_REQUEST_PASS_FAILED_STEP, { phase: "task ids", request: id, attempts, held: ids.length, count, error: why ?? "origin holds fewer ids than were asked for" });
        await branch.write(`log-requests: ${id} waits to try again`, { [seenPath(id)]: note("waiting to try again") }, lost);
        return false;
      }
      const refusedWhy = ids.length > 0 ? undefined : `no id could be reserved in ${LOG_REQUEST_ATTEMPTS} tries${why === undefined ? "" : `: ${logRequestClass(why)}`}. If a try did leave one behind, its holder is ${holder}`;
      const page = refusedWhy === undefined ? renderTaskIds({ name: id, holder, ids, count, at: ports.clock.iso() }) : renderLogRefusal(id, refusedWhy, ports.clock.iso());
      const commit = await branch.write(`log-requests: ${refusedWhy === undefined ? "answer" : "refuse"} ${id}`, { [answerPath(id)]: page }, lost);
      if (commit === undefined) return false;
      (refusedWhy === undefined ? answered : refused).push(id);
      ports.log(LOG_REQUEST_CLOSED_STEP, { request: id, outcome: refusedWhy === undefined ? "answered" : "refused", instance: ports.instance[0], commit, form: TASK_ID_REQUEST_FORM,
        ids, holder, count, attempts, found_after_cut_off: found, ...(refusedWhy === undefined ? {} : { why: refusedWhy }) });
      return true;
    }

    /** Marks requests in one commit; one that already says so is not marked again. */
    async function mark(requests: readonly OpenRequest[], state: string, attempts: (seen: Seen) => number): Promise<void> {
      const changed = requests.filter(({ seen }) => seen.state !== state || seen.attempts !== attempts(seen));
      if (changed.length === 0) return;
      await branch.write(`log-requests: ${named(changed)} ${changed.length === 1 ? "is" : "are"} ${state}`, Object.fromEntries(changed.map(({ id, seen }) =>
        [seenPath(id), `${JSON.stringify({ instance: ports.instance[0], state, attempts: attempts(seen), at: ports.clock.iso() })}\n`])));
    }

    /** One read for `group`, the shortest reach first. False while any of it still waits. */
    async function readTogether(group: readonly OpenRequest[], furthest: number): Promise<boolean> {
      const free = ports.headroom() ?? 0;
      // A window of up to a day needs less memory, so it goes ahead of the longer ones that still wait for theirs.
      const fits = group.filter((r) => free >= (isLight(r) ? LOG_REQUEST_LIGHT_START_BYTES : LOG_REQUEST_START_BYTES));
      await mark(group.filter((r) => !fits.includes(r)), "waiting for memory", (seen) => seen.attempts);
      if (fits.length === 0) return false;
      // A restart ends a read as a stop does, but forgets `takeNext`; the marks on the branch still say how often it happened.
      const cutOff = Math.max(...fits.map((r) => r.seen.attempts));
      const batch = fits.slice(0, takeNext.get(furthest) ?? Math.ceil(fits.length / 2 ** cutOff));
      const asked: OpenRequest[] = batch.map((r) => ({ ...r, seen: { state: "running", attempts: r.seen.attempts + 1 } }));
      await mark(batch, "running", (seen) => seen.attempts + 1);
      const reading = ports.run(batch.map((r) => r.text));
      const run = await (busy.size > 0 ? reading : besideRead(reading, new Set(batch.map(({ id }) => id)), furthest === READ_REACHES_MS[0]));
      if (run.outcome === "answered") {
        takeNext.delete(furthest);
        await close(batch.map(({ id, text, request }, i) => {
          const answer = run.answers[i]!;
          const violation = automationRedactionViolation(answer);
          return violation !== undefined ? refusal(id, `the answer was withheld by the ${violation.code} check`)
            : { id, page: renderLogAnswer(id, text, answer, ports.clock.iso()), extra: { form: request.form, rows: answer.read.rows, files: answer.read.files, shared: batch.length } };
        }));
        return batch.length === group.length;
      }
      if (run.outcome === "failed" && batch.length === 1) {
        await close([refusal(batch[0]!.id, `the read failed: ${run.why}`)]);
        return group.length === 1;
      }
      // Half as many next time, those with the shortest reach, so a read that was stopped still gets some of them answered.
      takeNext.set(furthest, Math.max(1, Math.floor(batch.length / 2)));
      await mark(asked, run.outcome === "memory" ? "waiting for memory" : "waiting for a smaller read", (seen) => seen.attempts - 1);
      return false;
    }
  };

  /**
   * W1-T19006: a read of old archives can take an hour on a busy host, and from 12-21 to 12-25 it held up 522 of 1,925 short
   * requests on core. While `reading` runs, new requests of the shortest reach get reads of their own, one at a time, each
   * only with the memory it needs. A failed look is one row; it never ends the long read. Beside a short read only task ids are given out.
   */
  const besideRead = async (reading: Promise<LogRequestRun>, busy: ReadonlySet<string>, idsOnly: boolean): Promise<LogRequestRun> => {
    let done = false;
    const ended = reading.finally(() => { done = true; });
    for (;;) {
      await Promise.race([ended, (ports.sleep ?? ((ms) => delay(ms, undefined, { ref: false })))(LOG_REQUEST_POLL_MS)]);
      if (done) return ended;
      try {
        await pass(busy, idsOnly);
      } catch (e) {
        // deliberate: the short requests stay open for the next look, and the long read goes on.
        ports.log(LOG_REQUEST_PASS_FAILED_STEP, { error: errorText(e), phase: "beside" });
      }
    }
  };

  /** Removes each request whose answer the branch already held a week ago, with its mark and its answer. An unanswered one stays. */
  const clean = async (): Promise<void> => {
    const destination = ports.destination();
    if ("off" in destination) return;
    const branch = logRequestBranch(ports, destination);
    const [head, before] = [await branch.head(), await branch.commitBefore(clockFromMillisFn(() => ports.clock.now() - LOG_REQUEST_KEPT_MS).iso())];
    if (head === undefined || before === undefined) return;
    const [files, old] = [await branch.files(head), await branch.files(before)];
    const done = [...old].flatMap(([path, { sha }]) => {
      const id = ANSWER_PATH.exec(path)?.[1];
      return id === undefined || files.get(path)?.sha !== sha ? [] : [id];
    });
    if (done.length === 0) return;
    const paths = done.flatMap((id) => [...requestPaths(id), seenPath(id), answerPath(id)]).filter((path) => files.has(path));
    const commit = await branch.write(`log-requests: remove ${done.length} answered over a week ago`, Object.fromEntries(paths.map((path) => [path, null])));
    ports.log(LOG_REQUEST_CLEANED_STEP, { requests: done.length, files: paths.length, files_left: files.size - paths.length, commit });
  };

  return async () => {
    const nowMs = ports.clock.now();
    if (nowMs - lastPollMs < LOG_REQUEST_POLL_MS) return { state: "idle" };
    lastPollMs = nowMs;
    let result: LogRequestPassResult;
    try {
      result = trace(await pass());
    } catch (e) {
      // deliberate: a failed pass is one row naming the error; the request stays open and the next pass tries again.
      const error = errorText(e);
      ports.log(LOG_REQUEST_PASS_FAILED_STEP, { error });
      return trace({ state: "failed", why: error });
    }
    if (ports.primary && nowMs - lastCleanMs >= LOG_REQUEST_CLEAN_MS) {
      lastCleanMs = nowMs;
      try {
        await clean();
      } catch (e) {
        // deliberate: what was answered stays answered; the old pages stay until the next clean-up, and the row says why.
        ports.log(LOG_REQUEST_PASS_FAILED_STEP, { error: errorText(e), phase: "clean" });
      }
    }
    return result;
  };
}

export interface LogRequestChildOptions {
  entry: string;
  stateDir: string;
  execArgv?: readonly string[];
  spawnChild?: typeof spawn;
  setPriority?: (pid: number, niceness: number) => void;
  env?: NodeJS.ProcessEnv;
  /** The daemon's ledger writer: with it, the kernel is told to end this child first when memory runs out. */
  log?: (step: string, extra?: Row) => void;
  room?: () => MemoryRoom;
}

/**
 * Runs one read in a child at the lowest priority. The child gets the requests on stdin, which stays open: when this
 * daemon ends, the pipe closes and the child ends with it. It is handed no credential, because it calls nothing.
 */
export function logRequestChildRunner(opts: LogRequestChildOptions): (requestTexts: readonly string[]) => Promise<LogRequestRun> {
  return (requestTexts) => new Promise((resolve) => {
    const env = opts.env ?? process.env;
    const small = isSmall((opts.room ?? readMemoryRoom)());
    const child = (opts.spawnChild ?? spawn)(process.execPath,
      [...(opts.execArgv ?? process.execArgv), `--max-old-space-size=${small ? LOG_REQUEST_SMALL_HEAP_MB : LOG_REQUEST_CHILD_HEAP_MB}`, opts.entry, LOG_REQUEST_CHILD_FLAG, opts.stateDir],
      { stdio: ["pipe", "pipe", "pipe"], env: Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "TZ"].flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]]))) });
    let out = "";
    let err = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { err = (err + chunk).slice(-4_000); });
    child.stdin!.on("error", () => { /* the child ended before it read the request; its exit says why */ });
    child.once("error", (e) => resolve({ outcome: "failed", why: logRequestClass(errorText(e)) }));
    child.once("close", (code, signal) => {
      if (code === LOG_REQUEST_MEMORY_EXIT) return resolve({ outcome: "memory" });
      if (code === 0) {
        try {
          const answers = JSON.parse(out) as LogRequestAnswer[];
          if (answers.length === requestTexts.length) return resolve({ outcome: "answered", answers });
          return resolve({ outcome: "failed", why: "the child did not answer every request" });
        } catch {
          // deliberate: a cut-off answer is a failed read, and the requester is told so.
          return resolve({ outcome: "failed", why: "the child ended without a whole answer" });
        }
      }
      const heap = /heap out of memory|heap limit/i.test(err);
      resolve({ outcome: "failed", why: heap ? `it needed more than ${small ? "512 MiB" : "1 GiB"} of memory; ask for a shorter window or fewer steps`
        : `the child ended with ${signal ?? `code ${String(code)}`}: ${logRequestClass(err.trim().split("\n").at(-1) ?? "")}` });
    });
    if (child.pid !== undefined) {
      try {
        (opts.setPriority ?? setPriority)(child.pid, 19);
      } catch {
        // deliberate: the child already ended, or this host refuses the call: the fold is bounded by its memory checks either way.
      }
    }
    if (opts.log !== undefined) rankTestSlotChildForOutOfMemory(child.pid, "log-read", opts.log);
    child.stdin!.write(`${JSON.stringify(requestTexts)}\n`);
  });
}

/** The daemon's live ports: the private repository of `owner`/`repo`, `gh`, and one child over the ledger beside `stateDir`. */
export function liveLogRequestPorts(o: { stateDir: string; owner: string; repo: string; primary: boolean; entry: string; execArgv?: readonly string[]; gh: GhJsonCall; taskIds?: { repoRoot: string; entry: string };
  clock: Clock; log: (step: string, extra?: Row) => void; registry?: EscalationRegistryRead }): LogRequestPorts {
  const code = `${o.owner}/${o.repo}`;
  return {
    destination: privateRecordsDestination({ stateDir: o.stateDir, code, reader: "log-requests", log: o.log, registry: o.registry }),
    api: ghMirrorApi(o.gh), instance: logRequestInstanceNames(o.repo, registryInstanceName(code, o.registry)), primary: o.primary,
    headroom: () => logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES),
    run: logRequestChildRunner({ entry: o.entry, stateDir: o.stateDir, log: o.log, ...(o.execArgv === undefined ? {} : { execArgv: o.execArgv }) }),
    ...(o.primary && o.taskIds !== undefined ? { taskIds: liveTaskIdPorts({ ...o.taskIds, ...(o.execArgv === undefined ? {} : { execArgv: o.execArgv }) }) } : {}),
    log: o.log, clock: o.clock,
  };
}
