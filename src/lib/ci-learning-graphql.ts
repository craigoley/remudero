import type { CorpusCommit } from "./ci-failure-corpus.js";
import type { RollupCheckEntry } from "./sweep.js";

/** One request carries up to twenty commits and their check/status contexts. */
export const CI_LEARNING_GRAPHQL_COMMITS_PER_PAGE = 20;
/** PRIMARY CONTROL: at most one hundred commits from a PR are read in one daily pass. */
export const CI_LEARNING_GRAPHQL_MAX_PAGES = 5;

/** One page of a commit's checks and statuses. */
const CONTEXT_PAGE = `nodes{__typename
            ... on CheckRun{name status conclusion startedAt completedAt detailsUrl externalId databaseId
              checkSuite{branch{name}
                matchingPullRequests(first:2,states:[OPEN,CLOSED,MERGED]){totalCount nodes{number}}
                workflowRun{databaseId event workflow{databaseId name}}}}
            ... on StatusContext{context state createdAt updatedAt}}
          pageInfo{hasNextPage endCursor}`;

const PR_COMMITS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      headRefName
      commits(first:20,after:$after){
        nodes{commit{oid statusCheckRollup{contexts(first:100){
          ${CONTEXT_PAGE}}}}}
        pageInfo{hasNextPage endCursor}
      }
    }
  }
}`;

type JsonObject = Record<string, unknown>;

/** A decoded rollup entry with an unambiguous PR association from its check suite. */
export interface CiLearningRollupEntry extends RollupCheckEntry {
  pullRequestHead?: true;
}

/** Commit-wide status contexts and check runs with an unknown or ambiguous PR association do not qualify. */
export function ranForPullRequest(entry: RollupCheckEntry): boolean {
  return (entry as CiLearningRollupEntry).pullRequestHead === true;
}

function optionalId(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) > 0 ? value as number : undefined;
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** One decoded page. `after` is the cursor of the next one, and is absent on the last. */
interface ContextPage { entries: CiLearningRollupEntry[]; after?: string }

/** A page we cannot decode, or that names no way to the next one, is unreadable, never an empty or green rollup. */
function contextPageFromGraphql(value: unknown, prNumber: number, headRefName: string | undefined): ContextPage | undefined {
  if (value === null) return { entries: [] };
  const rollup = object(value);
  const contexts = object(rollup?.contexts);
  const pageInfo = object(contexts?.pageInfo);
  if (contexts === undefined || pageInfo === undefined) return undefined;
  if (!Array.isArray(contexts.nodes) || typeof pageInfo.hasNextPage !== "boolean") return undefined;
  const after = pageInfo.hasNextPage ? optionalString(pageInfo.endCursor) : undefined;
  if (pageInfo.hasNextPage && (!after || contexts.nodes.length === 0)) return undefined;
  const entries: CiLearningRollupEntry[] = [];
  for (const raw of contexts.nodes) {
    const row = object(raw);
    if (row?.__typename === "CheckRun" && typeof row.name === "string" && typeof row.status === "string") {
      // The workflow identity keys a check run by workflow plus name: two workflows publishing one check name are two
      // producers, so one's later success cannot erase the other's failure (dedupeRollupByLatestAttempt).
      const suite = object(row.checkSuite);
      const run = object(suite?.workflowRun);
      const workflow = object(run?.workflow);
      const checkRunId = optionalId(row.databaseId);
      const workflowRunId = optionalId(run?.databaseId);
      const workflowId = optionalId(workflow?.databaseId);
      const workflowName = optionalString(workflow?.name) || undefined;
      const branch = optionalString(object(suite?.branch)?.name);
      const matchingPulls = object(suite?.matchingPullRequests);
      const matches = matchingPulls?.nodes;
      const prEvent = run?.event === "pull_request" || run?.event === "pull_request_target";
      // A shared branch and commit may match PRs targeting different bases. Never narrow this lookup by base.
      const uniqueMatch = matchingPulls?.totalCount === 1 && Array.isArray(matches) && matches.length === 1
        && object(matches[0])?.number === prNumber;
      entries.push({
        name: row.name,
        status: row.status,
        ...(typeof row.conclusion === "string" ? { conclusion: row.conclusion } : {}),
        ...(optionalString(row.startedAt) ? { startedAt: row.startedAt as string } : {}),
        ...(optionalString(row.completedAt) ? { completedAt: row.completedAt as string } : {}),
        ...(optionalString(row.detailsUrl) ? { detailsUrl: row.detailsUrl as string } : {}),
        ...(optionalString(row.externalId) ? { externalId: row.externalId as string } : {}),
        ...(checkRunId === undefined ? {} : { checkRunId }),
        ...(workflowRunId === undefined ? {} : { workflowRunId }),
        ...(workflowId === undefined ? {} : { workflowId }),
        ...(workflowName === undefined ? {} : { workflowName }),
        ...(prEvent && uniqueMatch && headRefName && branch === headRefName ? { pullRequestHead: true as const } : {}),
      });
    } else if (row?.__typename === "StatusContext" && typeof row.context === "string" && typeof row.state === "string") {
      entries.push({
        context: row.context,
        state: row.state,
        ...(optionalString(row.createdAt) ? { startedAt: row.createdAt as string } : {}),
      });
    } else {
      return undefined;
    }
  }
  return { entries, ...(after === undefined ? {} : { after }) };
}

/** A commit whose checks go past the page in hand. */
interface UnfinishedCommit { commit: CorpusCommit; entries: CiLearningRollupEntry[]; after: string; asked: readonly string[] }

/** The next page of every commit in `count`, each under its own alias, in one request. */
function nextContextsQuery(count: number): string {
  const each = Array.from({ length: count }, (_, i) => i);
  return `query($owner:String!,$repo:String!${each.map((i) => `,$oid${i}:GitObjectID!,$after${i}:String!`).join("")}){
  repository(owner:$owner,name:$repo){
    ${each.map((i) => `c${i}:object(oid:$oid${i}){... on Commit{statusCheckRollup{contexts(first:100,after:$after${i}){
          ${CONTEXT_PAGE}}}}}`).join("\n    ")}
  }
}`;
}

/** Reads on until each commit's checks are all in hand, and only then gives it a rollup. A core head carries more than
 *  one hundred checks since 2026-12-22, so its first page alone left every such commit out of the learning window. */
async function readRemainingContexts(owner: string, repo: string, prNumber: number, headRefName: string | undefined,
  started: UnfinishedCommit[], read: (args: string[]) => Promise<unknown>, yieldBetweenPages: () => Promise<void>): Promise<void> {
  let unfinished = started;
  while (unfinished.length > 0) {
    await yieldBetweenPages();
    const response = object(await read(["api", "graphql", "-f", `owner=${owner}`, "-f", `repo=${repo}`,
      ...unfinished.flatMap(({ commit, after }, i) => ["-f", `oid${i}=${commit.sha}`, "-f", `after${i}=${after}`]),
      "-f", `query=${nextContextsQuery(unfinished.length)}`]));
    if (Array.isArray(response?.errors) && response.errors.length > 0) throw new Error(`CI-learning PR #${prNumber} GraphQL errors`);
    const repository = object(object(response?.data)?.repository);
    const more: UnfinishedCommit[] = [];
    for (const [i, { commit, entries, after, asked }] of unfinished.entries()) {
      // A commit that had checks a moment ago has none only if this answer lost them.
      const next = contextPageFromGraphql(object(repository?.[`c${i}`])?.statusCheckRollup ?? undefined, prNumber, headRefName);
      const cursors = [...asked, after];
      // An unreadable page, or one that leads back to a page already read, leaves this commit without a rollup.
      if (next === undefined || (next.after !== undefined && cursors.includes(next.after))) continue;
      const joined = [...entries, ...next.entries];
      if (next.after === undefined) commit.rollup = joined;
      else more.push({ commit, entries: joined, after: next.after, asked: cursors });
    }
    unfinished = more;
  }
}

/** Read one PR's commits and both gate types in one GraphQL call per twenty commits, plus one per further page of
 * checks. A malformed/truncated PR throws; a page of checks that can't be read leaves that commit unreadable. */
export async function readCiPrGraphql(
  owner: string,
  repo: string,
  number: number,
  read: (args: string[]) => Promise<unknown>,
  yieldBetweenPages: () => Promise<void> = async () => {},
): Promise<CorpusCommit[]> {
  const commits: CorpusCommit[] = [];
  const seenCursors = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < CI_LEARNING_GRAPHQL_MAX_PAGES; page++) {
    const args = ["api", "graphql", "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`,
      "-f", `query=${PR_COMMITS_QUERY}`, ...(after === undefined ? [] : ["-f", `after=${after}`])];
    const response = object(await read(args));
    if (Array.isArray(response?.errors) && response.errors.length > 0) throw new Error(`CI-learning PR #${number} GraphQL errors`);
    const pullRequest = object(object(object(response?.data)?.repository)?.pullRequest);
    const connection = pullRequest?.commits;
    const headRefName = optionalString(pullRequest?.headRefName) || undefined;
    const rows = object(connection);
    const pageInfo = object(rows?.pageInfo);
    if (rows === undefined || pageInfo === undefined) {
      throw new Error(`CI-learning PR #${number} GraphQL commit page unreadable`);
    }
    if (!Array.isArray(rows.nodes) || typeof pageInfo.hasNextPage !== "boolean") {
      throw new Error(`CI-learning PR #${number} GraphQL commit page unreadable`);
    }
    const unfinished: UnfinishedCommit[] = [];
    for (const raw of rows.nodes) {
      const commit = object(object(raw)?.commit);
      if (typeof commit?.oid !== "string" || commit.oid.length === 0) {
        throw new Error(`CI-learning PR #${number} GraphQL commit SHA unreadable`);
      }
      const page = contextPageFromGraphql(commit.statusCheckRollup, number, headRefName);
      const kept: CorpusCommit = { sha: commit.oid };
      if (page?.after !== undefined) unfinished.push({ commit: kept, entries: page.entries, after: page.after, asked: [] });
      else if (page !== undefined) kept.rollup = page.entries;
      commits.push(kept);
    }
    await readRemainingContexts(owner, repo, number, headRefName, unfinished, read, yieldBetweenPages);
    if (!pageInfo.hasNextPage) return commits;
    if (typeof pageInfo.endCursor !== "string" || rows.nodes.length === 0 || seenCursors.has(pageInfo.endCursor)) {
      throw new Error(`CI-learning PR #${number} GraphQL cursor unreadable`);
    }
    seenCursors.add(pageInfo.endCursor);
    after = pageInfo.endCursor;
    await yieldBetweenPages();
  }
  throw new Error(`CI-learning PR #${number} exceeds ${CI_LEARNING_GRAPHQL_COMMITS_PER_PAGE * CI_LEARNING_GRAPHQL_MAX_PAGES} commits`);
}
