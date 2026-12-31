/**
 * W1-T17987: WHICH TASK IDS A TASK FILE ALREADY CARRIES, read from git alone.
 *
 * INVARIANT filed-id-keeps-its-reservation: a `refs/rmd-id/<id>` reservation is never deleted while a task file
 * names the id on main or on a live branch of the plan destination, or waits for the landing pull request. The ref
 * is a gate's evidence for that record: on 2026-12-22 one deletion after the record had landed (W1-T17977) turned
 * every later run of the destination's gate red.
 *
 * AN UNREADABLE ANSWER IS NOT "NO FILE". Every read here either answers or throws, and the callers keep the id.
 *
 * EACH FILE IS READ ONCE (W1-T20373). A live branch holds main's thousands of task files again: on 2026-12-31 one
 * question read 503 whole branches, 2.5 million hits and three CPU minutes, for 6,326 files that differ from main.
 * Main is searched whole; of the other branches only the files main does not hold, each once. Nothing is remembered
 * between questions, so no answer can be out of date.
 *
 * NO REF IS WRITTEN. The heads are fetched as objects only (`--refmap=`), so two lanes never contend for a
 * remote-tracking ref. A reason names the repository's role, never the private repository, branch or path.
 */
import { planDestinationRepository } from "./plan-destination.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { call, driveAsync, driveSync, type AnyGitRun, type GitAnswer, type Protocol } from "./task-id-reservation.js";

/** One repository that may hold a task file: `all` reads every live branch, `main` its main branch alone. */
export interface FiledIdPlace {
  name: "the plan destination" | "the public repository" | "the landing target";
  run: AnyGitRun;
  branches: "all" | "main";
  /** Its plan folder, when a layout override moved it from `plan`. */
  planDir?: string;
}

export interface FiledIdSources {
  places: () => readonly FiledIdPlace[];
  /** The ids of the task files that wait for the landing pull request on this host. */
  waiting?: () => readonly string[];
}

export type FiledIdVerdict = { filed: false } | { filed: true; where: string } | { filed: "unreadable"; reason: string };

const HEADS = "refs/heads/";
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** A hit names the commit and path on main, and the file's object alone on a branch. */
const HIT = /^[0-9a-f]{40,64}:(?:.+?:)?\s*(?:-\s+)?id:\s*["']?([A-Z0-9]+-T\d+)["']?\s*$/;

/** One read of `git grep` takes this many object names, well below the kernel's limit on a command line. */
const FILES_PER_READ = 2000;

const linesOf = (text: string): string[] => text.split("\n").filter(Boolean);

function* answered(place: FiledIdPlace, args: string[]): Protocol<string> {
  const answer = yield* call(() => place.run(args));
  if (answer.status !== 0) throw new Error(`${place.name}: git ${args[0]} exited ${answer.status}`);
  return answer.stdout;
}

/**
 * The wanted ids that the task files of `where` name: a commit and a path, or the objects of single files.
 *
 * git grep exits 1 for no match, and a git that was killed or cut off reaches us as 1 too. So "no match" is believed
 * only when a second search then lists every one of the files as a file without a match.
 */
function* namedIn(place: FiledIdPlace, ids: readonly string[], where: readonly string[], files: () => Protocol<number>): Protocol<Set<string>> {
  const pattern = `^[[:space:]]*(-[[:space:]]+)?id:[[:space:]]*["']?${ids.length === 1 ? ids[0]! : "[A-Z0-9]+-T[0-9]+"}["']?[[:space:]]*$`;
  const hits = yield* call(() => place.run(["grep", "--full-name", "--no-line-number", "--no-color", "-o", "-E", "-e", pattern, ...where]));
  if (hits.status === 1 && hits.stdout === "") {
    const all = yield* files();
    const without = all === 0 ? "" : yield* answered(place, ["grep", "-L", "--full-name", "--no-color", "-E", "-e", pattern, ...where]);
    if (linesOf(without).length !== all) throw new Error(`${place.name}: git grep did not read every file`);
  } else if (hits.status !== 0) throw new Error(`${place.name}: git grep exited ${hits.status}`);
  const named = new Set(linesOf(hits.stdout).map((line) => HIT.exec(line)?.[1]));
  return new Set(ids.filter((wanted) => named.has(wanted)));
}

function* filedInPlace(ids: readonly string[], place: FiledIdPlace): Protocol<Map<string, string>> {
  const found = new Map<string, string>();
  const listed = yield* answered(place, ["ls-remote", "--heads", "origin"]);
  const heads = linesOf(listed).map((line) => line.trim().split(/\s+/) as [string, string]);
  if (heads.length === 0) return found; // a repository with no branch holds no file
  if (heads.some(([sha, ref]) => !SHA.test(sha) || ref === undefined || !ref.startsWith(HEADS))) throw new Error(`${place.name}: the branch listing is malformed`);
  const main = heads.find(([, ref]) => ref === `${HEADS}main`);
  if (!main) throw new Error(`${place.name}: it has branches but no main`);
  const read = place.branches === "main" ? [main] : heads;
  yield* answered(place, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", ...read.map(([, ref]) => ref)]);
  const plan = place.planDir ?? "plan";
  const onMain = function* () { return linesOf(yield* answered(place, ["ls-tree", "-r", "--name-only", main[0], "--", plan])).length; };
  for (const id of yield* namedIn(place, ids, [main[0], "--", plan], onMain)) found.set(id, `a task file on the main branch of ${place.name}`);
  const others = [...new Set(read.map(([sha]) => sha))].filter((sha) => sha !== main[0]);
  const open = ids.filter((id) => !found.has(id));
  if (open.length === 0 || others.length === 0) return found;
  // Only main's plan folder is left out, not main: a file main holds elsewhere is a task file on a branch that has it in its plan.
  const mainPlan = (yield* answered(place, ["ls-tree", main[0], "--", plan])).split(/\s+/)[2];
  const files = linesOf(yield* answered(place, ["rev-list", "--objects", "--no-object-names", "--filter=object:type=blob", "--filter-provided-objects",
    ...others.map((sha) => `${sha}^{tree}`), ...(mainPlan === undefined ? [] : [`^${mainPlan}`]), "--", plan]));
  if (files.some((file) => !SHA.test(file))) throw new Error(`${place.name}: the file listing is malformed`);
  for (let at = 0; at < files.length; at += FILES_PER_READ) {
    const some = files.slice(at, at + FILES_PER_READ);
    for (const id of yield* namedIn(place, open, some, function* () { return some.length; })) found.set(id, `a task file on a live branch of ${place.name}`);
  }
  return found;
}

function* filedTaskIdsSteps(ids: readonly string[], sources: FiledIdSources): Protocol<Map<string, string>> {
  const found = new Map<string, string>();
  const bad = ids.find((id) => !/^[A-Z0-9]+-T\d+$/.test(id));
  if (bad !== undefined) throw new Error(`not a task id: ${JSON.stringify(bad)}`);
  if (ids.length === 0) return found;
  const waiting = new Set(sources.waiting?.() ?? []);
  for (const id of ids) if (waiting.has(id)) found.set(id, "a task file that waits for the landing pull request");
  for (const place of sources.places()) {
    for (const [id, where] of yield* filedInPlace(ids, place)) if (!found.has(id)) found.set(id, where);
  }
  return found;
}

/** Each of `ids` that a task file names, and where. Throws when a source does not answer. */
export function filedTaskIds(ids: readonly string[], sources: FiledIdSources): Map<string, string> {
  return driveSync(filedTaskIdsSteps(ids, sources));
}

const verdictOf = (taskId: string, found: Map<string, string>): FiledIdVerdict =>
  found.has(taskId) ? { filed: true, where: found.get(taskId)! } : { filed: false };
const unreadable = (error: unknown): FiledIdVerdict => ({ filed: "unreadable", reason: String((error as Error)?.message ?? error) });

/** Is `taskId` filed? Never throws: a source that does not answer is the third value, and it keeps the id. */
export function filedTaskId(taskId: string, sources: FiledIdSources): FiledIdVerdict {
  try {
    return verdictOf(taskId, filedTaskIds([taskId], sources));
  } catch (error) {
    // the third value: a source that did not answer is never "not filed"
    return unreadable(error);
  }
}

/** {@link filedTaskId} with its git awaited, for the daemon loop. */
export async function filedTaskIdAsync(taskId: string, sources: FiledIdSources): Promise<FiledIdVerdict> {
  try {
    return verdictOf(taskId, await driveAsync(filedTaskIdsSteps([taskId], sources)));
  } catch (error) {
    // the third value: a source that did not answer is never "not filed"
    return unreadable(error);
  }
}

/**
 * The repositories of this host. With a plan destination: all its live branches, and the public main, which still
 * holds the older records. With none: all live branches of the public repository. An unreadable host file throws.
 */
function hostFiledIdPlaces(stateDir: string | undefined, publicRun: AnyGitRun, runIn: (checkoutDir: string) => AnyGitRun): FiledIdPlace[] {
  const destination = planDestinationPlaces(stateDir, runIn);
  return [...destination, { name: "the public repository", run: publicRun, branches: destination.length === 0 ? "all" : "main" }];
}

/** The plan destination the host file names, or none when it names none. An unreadable host file throws. */
function planDestinationPlaces(stateDir: string | undefined, runIn: (checkoutDir: string) => AnyGitRun): FiledIdPlace[] {
  const named = planDestinationRepository(stateDir);
  if (named.outcome === "unreadable") throw new Error("the host file that names the plan destination is unreadable");
  return named.outcome === "off" ? [] : [{ name: "the plan destination", run: runIn(named.checkoutDir), branches: "all" }];
}

/** A failed git call as the answer the protocols read: `execFileSync` names its exit `status`, `execFile` names it `code`. */
export function failedGitAnswer(error: unknown): GitAnswer {
  const failed = error as { status?: unknown; code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
  const exit = typeof failed?.status === "number" ? failed.status : failed?.code;
  return { status: typeof exit === "number" ? exit : 1, stdout: String(failed?.stdout ?? ""), stderr: String(failed?.stderr || failed?.message || error) };
}

/** What a lane of this host gives its release: where the host file is, the public repository's git, the landing queue. */
export interface HostFiledIds {
  stateDir: () => string | undefined;
  publicRun: AnyGitRun;
  waiting?: FiledIdSources["waiting"];
  timeoutMs?: number;
}
const MAX_LISTING_BYTES = 1 << 26;

/** One synchronous git command in a checkout, its failure an answer and not a throw. */
export type GitIn = (dir: string, args: string[], opts: { timeout?: number; maxBuffer: number }) => { status: number | null; stdout: string; stderr: string };

/** This host's sources read with synchronous git, which the caller gives: the command line only. */
export function hostFiledIdSources(host: HostFiledIds, gitIn: GitIn): FiledIdSources {
  const runIn = (dir: string) => (args: string[]): GitAnswer => {
    const answer = gitIn(dir, args, { timeout: host.timeoutMs, maxBuffer: MAX_LISTING_BYTES });
    return { ...answer, status: answer.status ?? 1 };
  };
  return { places: () => hostFiledIdPlaces(host.stateDir(), host.publicRun, runIn), waiting: host.waiting };
}

/** {@link hostFiledIdSources} with every git call awaited, for the daemon loop. */
export function hostFiledIdSourcesAsync(host: HostFiledIds): FiledIdSources {
  return { places: () => hostFiledIdPlaces(host.stateDir(), host.publicRun, gitInAsync(host.timeoutMs)), waiting: host.waiting };
}

const gitInAsync = (timeoutMs?: number) => (dir: string) => async (args: string[]): Promise<GitAnswer> => {
  try {
    return { status: 0, stdout: await hostWorktreeGitAsync(dir, args, { timeout: timeoutMs, maxBuffer: MAX_LISTING_BYTES }), stderr: "" };
  } catch (error) {
    // the protocol reads the exit status and stderr this carries, and refuses to call it "no file"
    return failedGitAnswer(error);
  }
};

/** The plan destination alone, for a landing whose own target is another repository. */
export const planDestinationPlacesAsync = (stateDir: string): FiledIdPlace[] => planDestinationPlaces(stateDir, gitInAsync());
