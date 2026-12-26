import { runBranchTaskId } from "./remedy-effect.js";

/** One row for each direct merge whose squash text lacked its task's line: `outcome` is `added` or `left_out`. */
export const SQUASH_TASK_LINE_STEP = "automerge.squash_task_line";

/** The most a slow read can hold a merge back. The read usually ends before the security evidence it runs beside. */
const READ_LIMIT_MS = 10_000;
/** GitHub refuses a longer body than this in a pull request, and one argument of a command holds at most twice as much. */
const TEXT_LIMIT = 65_536;

const TASK_LINE = /^Remudero-Task:[ \t]*(\S+)[ \t]*$/gm;

const QUERY = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number)" +
  "{body headRefName headRefOid viewerMergeBodyText(mergeType:SQUASH)}}}";

export type SquashTaskLine =
  /** The text already names a task, or the branch builds none: GitHub's own text is right as it stands. */
  | { outcome: "not_needed" }
  | { outcome: "added"; taskId: string; message: string }
  | { outcome: "left_out"; reason: string; taskId?: string };

/**
 * What a squash merge of `target` at `head` should say. Main's readers learn that a task merged from the `Remudero-Task:`
 * line in the squash commit, and GitHub builds that text from the branch's commits alone. OBSERVED 2026-12-26: 57 builds
 * merged in 7 days with the line in the pull request's text only.
 *
 * INVARIANT branch-confirms: the line is added only when the pull request's text names exactly one task and the run branch
 * was cut for that same task, because anyone who can edit the text could name another.
 * INVARIANT merge-never-waits: every failure, and a read over the limit, answers `left_out`. It never throws.
 */
export async function squashTaskLine(
  target: { owner: string; repo: string; prNumber: number },
  /** The head the merge will name, still being read: the text is read beside the security evidence, so it adds no wait of its own. */
  head: Promise<string | undefined>,
  read: (args: string[]) => Promise<unknown>,
  limitMs = READ_LIMIT_MS,
): Promise<SquashTaskLine> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      read(["api", "graphql", "-f", `query=${QUERY}`, "-f", `owner=${target.owner}`, "-f", `repo=${target.repo}`, "-F", `number=${target.prNumber}`]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${limitMs} ms`)), limitMs); }),
    ]) as { data?: { repository?: { pullRequest?: Record<string, unknown> | null } | null } } | null;
    const pr = answer?.data?.repository?.pullRequest;
    const { body, headRefName, headRefOid, viewerMergeBodyText: text } = pr ?? {};
    if (typeof body !== "string" || typeof headRefName !== "string" || typeof text !== "string") return { outcome: "left_out", reason: "unreadable" };
    const built = runBranchTaskId(headRefName)?.taskId;
    if (built === undefined || text.search(TASK_LINE) >= 0) return { outcome: "not_needed" };
    const named = new Set([...body.matchAll(TASK_LINE)].map((match) => match[1]!));
    if (named.size !== 1) return { outcome: "left_out", taskId: built, reason: named.size === 0 ? "no_task_named" : "several_tasks_named" };
    if (!named.has(built)) return { outcome: "left_out", taskId: built, reason: "another_task_named" };
    // The merge names its own head, and GitHub refuses a moved one: a text read at another head describes other commits.
    const merging = await head;
    if (merging !== undefined && headRefOid !== merging) return { outcome: "left_out", taskId: built, reason: "head_moved" };
    // A blank line before it, unless the text ends with the co-author lines git reads as one block with it.
    const message = `${text.trimEnd()}${/(?:^|\n)[A-Za-z-]+: [^\n]*$/.test(text.trimEnd()) ? "\n" : "\n\n"}Remudero-Task: ${built}`.trimStart();
    if (message.length > TEXT_LIMIT) return { outcome: "left_out", taskId: built, reason: "text_too_long" };
    return { outcome: "added", taskId: built, message };
  } catch (error) {
    // Reason: the line is a convenience for readers of main, so a failed read merges with GitHub's own text and is recorded.
    return { outcome: "left_out", reason: `unreadable: ${String((error as Error)?.message ?? error).slice(0, 200)}` };
  } finally {
    clearTimeout(timer);
  }
}
