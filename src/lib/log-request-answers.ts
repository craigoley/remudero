/**
 * W1-T18063 — carries log requests and their answers through one branch of the private ops repository.
 *
 * A project thread cannot reach the host, so every ledger question waited for a host session to run a script by hand.
 * A thread now commits `requests/<id>.json` to the `log-requests` branch. The daemon it names marks the request seen,
 * runs one fold at a time in a low-priority child that is given no credential, and commits `answers/<id>.md`.
 *
 * INVARIANT answers-change-nothing: a pass never posts a status, comment or pull request, never writes any ref but
 * `refs/heads/log-requests`, refuses a destination GitHub does not report private (checked before every write), and
 * never throws into its caller. With it off or failing, the daemon behaves exactly as without it.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { setPriority } from "node:os";
import { automationRedactionViolation } from "./automation-action.js";
import type { Clock } from "./clock.js";
import {
  LOG_REQUEST_MAX_BYTES, logRequestClass, logRequestGuide, parseLogRequest, renderLogAnswer, renderLogRefusal, type LogRequest, type LogRequestAnswer,
} from "./log-request.js";
import { planDestinationRepository } from "./plan-destination.js";
import { ghMirrorApi, type GhJsonCall, type MirrorApi } from "./review-reasons-mirror.js";
import { readMemoryHeadroom } from "./test-slot.js";

type Row = Record<string, unknown>;

/** The one branch a pass reads and writes. */
export const LOG_REQUEST_BRANCH = "log-requests";
/** One row per answered or refused request. */
export const LOG_REQUEST_CLOSED_STEP = "log_request.closed";
/** One row per pass that failed; the request stays open for the next pass. */
export const LOG_REQUEST_PASS_FAILED_STEP = "log_request.pass_failed";
export const LOG_REQUEST_CHILD_FLAG = "--log-request-child";

const GIB = 1024 ** 3;
/** Free memory a fold needs to start, and what a fold over at most a day needs. Reviews and builds come first. */
export const LOG_REQUEST_START_BYTES = 5 * GIB;
export const LOG_REQUEST_LIGHT_START_BYTES = 3.5 * GIB;
/** A running fold stops itself below this, and its request waits for memory again. */
export const LOG_REQUEST_STOP_BYTES = 3 * GIB;
const LIGHT_WINDOW_MS = 24 * 60 * 60_000;
export const LOG_REQUEST_CHILD_HEAP_MB = 1_024;
/** The child's exit code when it stopped to give memory back. */
export const LOG_REQUEST_MEMORY_EXIT = 75;
/** How often the branch head is read. */
export const LOG_REQUEST_POLL_MS = 120_000;
/** Daemon restarts end a fold; a request that has been cut off this often is too long to finish between two. */
export const LOG_REQUEST_ATTEMPTS = 3;
/** How long a request for another instance may stay unseen before the core daemon says that nobody took it. */
export const LOG_REQUEST_UNSEEN_MS = 60 * 60_000;

export type LogRequestRun = { outcome: "answered"; answer: LogRequestAnswer } | { outcome: "memory" } | { outcome: "failed"; why: string };

export interface LogRequestPorts {
  destination: () => { owner: string; repo: string } | { off: string };
  api: MirrorApi;
  /** The names this daemon answers to; the first is the one it signs with. */
  instance: readonly string[];
  /** True on the core daemon, which closes requests that no daemon can take. */
  primary: boolean;
  headroom: () => number | undefined;
  run: (requestText: string) => Promise<LogRequestRun>;
  log: (step: string, extra: Row) => void;
  clock: Clock;
}

/** The names a daemon for `repo` answers to: `remudero` is also `core`, and `remudero-site` is also `site`. */
export function logRequestInstanceNames(repo: string): string[] {
  const name = repo.toLowerCase();
  return name === "remudero" ? ["core", name] : name.startsWith("remudero-") ? [name.slice("remudero-".length), name] : [name];
}

const blobSha = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
const errorText = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 2_000);
const REQUEST_PATH = /^requests\/([a-z0-9][a-z0-9-]{2,60})\.json$/;
const seenPath = (id: string): string => `seen/${id}.json`;
const answerPath = (id: string): string => `answers/${id}.md`;

interface TreeEntry { sha: string; size: number }
interface Seen { state: string; attempts: number }

/** The branch as one pass uses it. Every write re-reads the head, so it never undoes a commit made meanwhile. */
function branchOf(ports: LogRequestPorts, destination: { owner: string; repo: string }) {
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
  const write = async (message: string, changes: Record<string, string>): Promise<string> => {
    const meta = await ports.api(["api", repo]) as Row;
    if (meta?.private !== true || (meta.visibility !== undefined && meta.visibility !== "private")) {
      throw new Error(`refused: GitHub does not report ${destination.owner}/${destination.repo} private`);
    }
    for (let tries = 1; ; tries++) {
      const parent = await head();
      const base = parent === undefined ? undefined : await ports.api(["api", `${repo}/git/commits/${parent}`]) as { tree?: { sha?: unknown } };
      const tree = await ports.api(["api", "--method", "POST", `${repo}/git/trees`, "--input", "-"], {
        ...(base === undefined ? {} : { base_tree: base.tree?.sha }),
        tree: Object.entries(changes).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })),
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
        // deliberate: another writer moved the branch; the change is rebuilt on its new head, twice at most.
        if (tries === 3 || !/fast forward|already exists/i.test(errorText(e))) throw e;
      }
    }
  };
  return { head, files, text, write };
}

export type LogRequestPassResult = { state: "off" | "idle" | "waiting" | "failed"; why?: string } | { state: "closed"; id: string; outcome: "answered" | "refused" };

/**
 * One daemon's pass over the branch, closing at most one request. It holds the last branch head it found nothing to do
 * at, so an unchanged branch costs one read every {@link LOG_REQUEST_POLL_MS}. Never throws.
 */
export function createLogRequestPass(ports: LogRequestPorts): () => Promise<LogRequestPassResult> {
  let lastPollMs = -Infinity;
  let settledHead: string | undefined;
  /** When this daemon first saw each open request. A Map keeps that order, so it is also the order they are answered in. */
  const firstSeenMs = new Map<string, number>();

  const pass = async (): Promise<LogRequestPassResult> => {
    const destination = ports.destination();
    if ("off" in destination) return { state: "off", why: destination.off };
    const branch = branchOf(ports, destination);
    const head = await branch.head();
    if (head !== undefined && head === settledHead) return { state: "idle" };
    const guide = logRequestGuide();
    const files = head === undefined ? new Map<string, TreeEntry>() : await branch.files(head);
    if (ports.primary && files.get("README.md")?.sha !== blobSha(guide)) await branch.write("log-requests: write the guide (W1-T18063)", { "README.md": guide });

    const close = async (id: string, outcome: "answered" | "refused", page: string, extra: Row): Promise<LogRequestPassResult> => {
      const commit = await branch.write(`log-requests: ${outcome === "answered" ? "answer" : "refuse"} ${id} (W1-T18063)`, { [answerPath(id)]: page });
      ports.log(LOG_REQUEST_CLOSED_STEP, { request: id, outcome, instance: ports.instance[0], commit, ...extra });
      return { state: "closed", id, outcome };
    };
    const refuse = (id: string, why: string): Promise<LogRequestPassResult> => close(id, "refused", renderLogRefusal(id, why, ports.clock.iso()), { why });

    const open = new Map([...files].sort((a, b) => a[0].localeCompare(b[0])).flatMap(([path, entry]) => {
      const id = REQUEST_PATH.exec(path)?.[1];
      return id === undefined || files.has(answerPath(id)) ? [] : [[id, entry] as const];
    }));
    for (const id of firstSeenMs.keys()) if (!open.has(id)) firstSeenMs.delete(id);
    for (const id of open.keys()) if (!firstSeenMs.has(id)) firstSeenMs.set(id, ports.clock.now());

    let waiting = false;
    for (const [id, since] of [...firstSeenMs]) {
      const entry = open.get(id)!;
      const oversized = entry.size > LOG_REQUEST_MAX_BYTES;
      const text = oversized ? "" : await branch.text(entry);
      const parsed = oversized ? { ok: false as const, why: `the request is larger than ${LOG_REQUEST_MAX_BYTES} bytes` } : parseLogRequest(text);
      const named = parsed.ok ? parsed.request.instance : "instance" in parsed ? parsed.instance : undefined;
      if (named !== undefined && !ports.instance.includes(named)) {
        if (!ports.primary || files.has(seenPath(id))) continue;
        if (ports.clock.now() - since >= LOG_REQUEST_UNSEEN_MS) return await refuse(id, `no daemon answers for "${named}": it is not running, it is parked, or no instance has that name`);
        waiting = true;
        continue;
      }
      if (!parsed.ok) {
        if (named === undefined && !ports.primary) continue;
        return await refuse(id, parsed.why);
      }
      // W1-T18284: a request that waits for memory holds back no smaller one behind it.
      const result = await answer(id, text, parsed.request, files.get(seenPath(id)));
      if (result.state !== "waiting") return result;
      waiting = true;
    }
    settledHead = waiting ? undefined : head;
    return { state: waiting ? "waiting" : "idle" };

    async function answer(id: string, text: string, request: LogRequest, mark: TreeEntry | undefined): Promise<LogRequestPassResult> {
      const seen: Seen = mark === undefined ? { state: "new", attempts: 0 } : JSON.parse(await branch.text(mark)) as Seen;
      const note = async (state: string, attempts: number): Promise<void> => {
        await branch.write(`log-requests: ${id} is ${state} (W1-T18063)`,
          { [seenPath(id)]: `${JSON.stringify({ instance: ports.instance[0], state, attempts, at: ports.clock.iso() })}\n` });
      };
      if (seen.attempts >= LOG_REQUEST_ATTEMPTS) {
        return refuse(id, `the read was cut off ${seen.attempts} times by a daemon restart; ask for a shorter window or fewer steps`);
      }
      const light = (request.untilMs ?? ports.clock.now()) - request.sinceMs <= LIGHT_WINDOW_MS;
      const free = ports.headroom();
      if (free === undefined || free < (light ? LOG_REQUEST_LIGHT_START_BYTES : LOG_REQUEST_START_BYTES)) {
        if (seen.state !== "waiting for memory") await note("waiting for memory", seen.attempts);
        return { state: "waiting", why: "memory" };
      }
      await note("running", seen.attempts + 1);
      const run = await ports.run(text);
      if (run.outcome === "memory") {
        await note("waiting for memory", seen.attempts);
        return { state: "waiting", why: "memory" };
      }
      if (run.outcome === "failed") return refuse(id, `the read failed: ${run.why}`);
      const violation = automationRedactionViolation(run.answer);
      if (violation !== undefined) return refuse(id, `the answer was withheld by the ${violation.code} check`);
      return close(id, "answered", renderLogAnswer(id, text, run.answer, ports.clock.iso()), { form: request.form, rows: run.answer.read.rows, files: run.answer.read.files });
    }
  };

  return async () => {
    const nowMs = ports.clock.now();
    if (nowMs - lastPollMs < LOG_REQUEST_POLL_MS) return { state: "idle" };
    lastPollMs = nowMs;
    try {
      return await pass();
    } catch (e) {
      // deliberate: a failed pass is one row naming the error; the request stays open and the next pass tries again.
      const error = errorText(e);
      ports.log(LOG_REQUEST_PASS_FAILED_STEP, { error });
      return { state: "failed", why: error };
    }
  };
}

export interface LogRequestChildOptions {
  entry: string;
  stateDir: string;
  execArgv?: readonly string[];
  spawnChild?: typeof spawn;
  setPriority?: (pid: number, niceness: number) => void;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs one request in a child at the lowest priority. The child gets the request on stdin, which stays open: when this
 * daemon ends, the pipe closes and the child ends with it. It is handed no credential, because it calls nothing.
 */
export function logRequestChildRunner(opts: LogRequestChildOptions): (requestText: string) => Promise<LogRequestRun> {
  return (requestText) => new Promise((resolve) => {
    const env = opts.env ?? process.env;
    const child = (opts.spawnChild ?? spawn)(process.execPath,
      [...(opts.execArgv ?? process.execArgv), `--max-old-space-size=${LOG_REQUEST_CHILD_HEAP_MB}`, opts.entry, LOG_REQUEST_CHILD_FLAG, opts.stateDir],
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
          return resolve({ outcome: "answered", answer: JSON.parse(out) as LogRequestAnswer });
        } catch {
          // deliberate: a cut-off answer is a failed read, and the requester is told so.
          return resolve({ outcome: "failed", why: "the child ended without a whole answer" });
        }
      }
      const heap = /heap out of memory|heap limit/i.test(err);
      resolve({ outcome: "failed", why: heap ? "it needed more than 1 GiB of memory; ask for a shorter window or fewer steps"
        : `the child ended with ${signal ?? `code ${String(code)}`}: ${logRequestClass(err.trim().split("\n").at(-1) ?? "")}` });
    });
    if (child.pid !== undefined) {
      try {
        (opts.setPriority ?? setPriority)(child.pid, 19);
      } catch {
        // deliberate: the child already ended, or this host refuses the call: the fold is bounded by its memory checks either way.
      }
    }
    child.stdin!.write(`${JSON.stringify(requestText)}\n`);
  });
}

/** The daemon's live ports: the named private ops repository, `gh`, and one child over the ledger beside `stateDir`. */
export function liveLogRequestPorts(o: { stateDir: string; repo: string; primary: boolean; entry: string; execArgv?: readonly string[]; gh: GhJsonCall;
  clock: Clock; log: (step: string, extra: Row) => void }): LogRequestPorts {
  return {
    destination: () => {
      const named = planDestinationRepository(o.stateDir);
      if (named.outcome === "named") return { owner: named.owner, repo: named.repo };
      return { off: named.outcome === "unreadable" ? named.reason : "no private plan destination is named" };
    },
    api: ghMirrorApi(o.gh), instance: logRequestInstanceNames(o.repo), primary: o.primary, headroom: () => readMemoryHeadroom(),
    run: logRequestChildRunner({ entry: o.entry, stateDir: o.stateDir, ...(o.execArgv === undefined ? {} : { execArgv: o.execArgv }) }),
    log: o.log, clock: o.clock,
  };
}
