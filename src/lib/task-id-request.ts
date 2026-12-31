/**
 * W1-T19739 — reserves task ids for a project thread that asks through the `log-requests` branch.
 *
 * A thread in the cloud cannot push `refs/rmd-id/*`, so every id was reserved by hand on the host. The core daemon now
 * takes `{"form": "reserve_ids"}` and runs the same `next-task-id --reserve` the host session ran.
 *
 * INVARIANT an-answered-id-is-held: an answer names only ids whose anchor on origin was read back and names the holder of
 * that one request. The atomic ref still decides who gets an id; this module never writes one itself.
 */
import { randomInt } from "node:crypto";
import { TASK_ID_REQUEST_FORM, TASK_ID_REQUEST_MOST } from "./log-request.js";
import { execFileRouted } from "./spawn-helper.js";
import {
  gitReservationRunnerAsync, parseReservationHolderLine, RESERVATION_REF_RE, taskIdReservationRef, type GitAnswer,
} from "./task-id-reservation.js";
import { isAllocatableTaskId } from "./task-id.js";

/** BACKSTOP: how long the reserving command may run. The next try finds what it reserved before it was stopped. */
const RESERVE_TIMEOUT_MS = 4 * 60_000;
const LOOK_GIT_TIMEOUT_MS = 60_000;
/** After how long another daemon may take a request over. A try is one command and two looks, which end well before that. */
export const TASK_ID_LEASE_MS = 15 * 60_000;
/** How many of the newest reservations a look reads. The command starts above every id already held, so its own are among them. */
export const TASK_ID_LOOK_BACK = 200;

export type ParsedTaskIdRequest = { ok: true; count: number } | { ok: false; why: string };

/** Undefined when `text` is not a request for ids, so every other request keeps its own reader. */
export function parseTaskIdRequest(text: string, instances: readonly string[]): ParsedTaskIdRequest | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined; // deliberate: the log-request reader names the fault of a file that is not JSON.
  }
  if (raw === null || typeof raw !== "object") return undefined;
  const { form, instance, count = 1, ...rest } = raw as Record<string, unknown>;
  if (form !== TASK_ID_REQUEST_FORM || typeof instance !== "string" || !instances.includes(instance)) return undefined;
  if (Object.keys(rest).length > 0) return { ok: false, why: `the ${TASK_ID_REQUEST_FORM} form takes only instance, form and count` };
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > TASK_ID_REQUEST_MOST) {
    return { ok: false, why: `count must be a whole number from 1 to ${TASK_ID_REQUEST_MOST}` };
  }
  return { ok: true, count };
}

/**
 * A holder no other request has. Origin is public, so it carries nothing of the request; and it is letters only, because a
 * filter on the way to a thread masks long runs of digits and the thread could then not name its own holder.
 */
export function newTaskIdHolder(): string {
  return `run-unfiled-asked-${Array.from({ length: 14 }, () => "bcdfghjkmnpqrstvwxz"[randomInt(19)]).join("")}`;
}
export const TASK_ID_HOLDER = /^run-unfiled-asked-[a-z]{14}$/;

export interface TaskIdPorts {
  /** Every id whose anchor on origin names `holder`, lowest first. Throws when origin cannot be read. */
  heldBy: (holder: string) => Promise<string[]>;
  /** One try at reserving `count` more. It resolves on any outcome, since only {@link TaskIdPorts.heldBy} says what is held. */
  reserve: (holder: string, count: number) => Promise<{ failed?: string }>;
}

export interface TaskIdResult { ids: string[]; found: number; why?: string }

/** Ends with what origin holds for `holder`. An earlier try may have been cut off after it reserved, so that is looked up first. */
export async function reserveTaskIds(ports: TaskIdPorts, o: { holder: string; count: number; retry: boolean; mayReserve: boolean }): Promise<TaskIdResult> {
  const before = o.retry ? await ports.heldBy(o.holder) : [];
  if (before.length >= o.count || !o.mayReserve) return { ids: before, found: before.length };
  const { failed } = await ports.reserve(o.holder, o.count - before.length);
  return { ids: await ports.heldBy(o.holder), found: before.length, ...(failed === undefined ? {} : { why: failed }) };
}

export function renderTaskIds(o: { name: string; holder: string; ids: readonly string[]; count: number; at: string }): string {
  return `# ${o.name}

Reserved ${o.ids.length} of ${o.count} task ${o.count === 1 ? "id" : "ids"} on ${o.at}. Each one was read back from origin.

| id | holder |
| --- | --- |
${o.ids.map((id) => `| ${id} | ${o.holder} |`).join("\n")}

- No other thread can get ${o.ids.length === 1 ? "this id" : "these ids"}. Check one with \`git ls-remote origin ${taskIdReservationRef(o.ids[0]!)}\` in a clone of the public repository.
- Put this line in the \`note\` of each task record: \`reservation hand-off: ${o.holder}\`
- File the record soon. After two hours, an id that no record names can be taken over.
- If you build the task yourself, hold it in the record you file, or the fleet may build it too. Choose your branch name first, with the time now in milliseconds:

      dispatch_hold: true
      dispatch_hold_until: ["open:run-${o.ids[0]!}-<milliseconds>"]

- Open the pull request from the branch that the hold names. The hold then ends by itself. If you give the build up, remove both lines.
${o.ids.length < o.count ? "- Fewer ids than you asked for could be reserved. Ask for the rest under a new name.\n" : ""}`;
}

/** Ids on origin whose anchor names `holder`, among the newest {@link TASK_ID_LOOK_BACK}: one listing, one fetch and one read. */
export async function taskIdsHeldBy(holder: string, run: (args: string[]) => Promise<GitAnswer>): Promise<string[]> {
  const must = async (args: string[]): Promise<string> => {
    const answer = await run(args);
    if (answer.status !== 0) throw new Error(`git ${args[0]} for the reservations failed: ${answer.stderr.trim().slice(-300)}`);
    return answer.stdout;
  };
  const anchors = (await must(["ls-remote", "origin", "refs/rmd-id/*"])).split("\n").flatMap((line) => {
    const n = RESERVATION_REF_RE.exec(line.trimEnd())?.[1];
    return n === undefined || !isAllocatableTaskId(Number(n)) ? [] : [{ n: Number(n), sha: line.split("\t")[0]! }];
  }).sort((a, b) => b.n - a.n).slice(0, TASK_ID_LOOK_BACK);
  if (anchors.length === 0) return [];
  await must(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", ...anchors.map(({ n }) => taskIdReservationRef(`W1-T${n}`))]);
  const messages = new Map((await must(["log", "--no-walk=unsorted", "--format=%H%x00%B%x01", ...new Set(anchors.map(({ sha }) => sha))])).split("\x01")
    .map((entry): [string, string] => [entry.trimStart().split("\0")[0]!, entry.split("\0")[1] ?? ""]));
  return anchors.filter(({ sha }) => {
    const parsed = parseReservationHolderLine(messages.get(sha) ?? "");
    return parsed.status === "known" && parsed.holder.branch === holder;
  }).map(({ n }) => `W1-T${n}`).reverse();
}

/** The daemon's live ports: git in the public checkout, and the `next-task-id` verb in a child of its own. */
export function liveTaskIdPorts(o: { repoRoot: string; entry: string; execArgv?: readonly string[] }): TaskIdPorts {
  const git = gitReservationRunnerAsync(o.repoRoot, { timeoutMs: LOOK_GIT_TIMEOUT_MS });
  return {
    heldBy: (holder) => taskIdsHeldBy(holder, git),
    reserve: async (holder, count) => {
      try {
        await execFileRouted(process.execPath,
          [...(o.execArgv ?? process.execArgv), o.entry, "next-task-id", "--reserve", "--count", String(count), "--branch", holder],
          { cwd: o.repoRoot, encoding: "utf8", env: { ...process.env, RMD_SELF_SYNC_DONE: "1" }, maxBuffer: 1 << 24, timeout: RESERVE_TIMEOUT_MS, killSignal: "SIGKILL" });
        return {};
      } catch (e) {
        // deliberate: the look at origin that follows says what is held; the last line of the command says why it is not more.
        const said = String((e as { stderr?: unknown }).stderr ?? "").trim().split("\n").at(-1);
        return { failed: said === undefined || said === "" ? String((e as Error).message) : said };
      }
    },
  };
}
