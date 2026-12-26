/**
 * test/helpers/fake-github.ts — W1-T2903: the shared fake `GitHub` gateway.
 *
 * WHY THIS EXISTS. Audit recon-2026-09-05 R-41 counted 70 distinct fake-GitHub builder names
 * across 129 files (`function fakeGitHub(` alone in 41 of them) — nearly all of them the exact
 * same four-method literal:
 *
 *   function fakeGitHub(): GitHub {
 *     return { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined,
 *       prBody: () => undefined };
 *   }
 *
 * `GitHub` (src/lib/status.ts) declares those four as its only REQUIRED members; everything else
 * is optional. Measured 2026-09-08 over the same `test/*.test.ts` population, the three
 * next-most-faked optional members are `reviewState` (80 files), `autoMergeArmed` (76) and
 * `readFailed` (44) — an order of magnitude ahead of the rest of the interface. Together with the
 * four required members that is SEVEN domain-gateway methods answered by default, so a caller
 * overriding just one of the three optional ones does not also have to remember to restate the
 * four required ones.
 *
 * "A recording gateway" — the shape review tests need (asserting WHICH ref a status derivation
 * actually read) and daemon tests need (asserting a credit read happened exactly once, not per
 * poll). Recording is uniform: EVERY method on the returned object — the seven defaults above,
 * and any additional optional `GitHub` member a caller passes in `overrides` — is wrapped to push
 * onto `.calls` before returning, so overriding a method never silently opts it out of being
 * recorded.
 */
import { createHash } from "node:crypto";
import type { TraceGithub } from "#src/lib/trace.js";
import type { GitHub } from "../../src/lib/status.js";

/** One recorded invocation: the method name and the exact arguments it was called with. */
export interface FakeGitHubCall {
  method: string;
  args: unknown[];
}

export interface FakeGitHub extends GitHub {
  /** Every call this gateway received, in call order — the recording half of "a recording
   *  gateway". Mutated in place, so a reference taken before a call still sees it. */
  readonly calls: FakeGitHubCall[];
}

type AnyFn = (...args: unknown[]) => unknown;

function recordingProxyOf<T extends Record<string, unknown>>(target: T, calls: FakeGitHubCall[]): T {
  const wrapped: Record<string, unknown> = {};
  for (const key of Object.keys(target)) {
    const value = target[key];
    if (typeof value === "function") {
      const fn = value as AnyFn;
      wrapped[key] = (...args: unknown[]) => {
        const result = fn(...args);
        calls.push({ method: key, args });
        return result;
      };
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped as T;
}

/**
 * Build a fake `GitHub` gateway. The seven domain-gateway methods described in the module doc
 * answer with harmless defaults (no PR/ref ever resolves, no read ever "fails"); pass `overrides`
 * to replace any of those — or add any OTHER optional `GitHub` member (`changedFiles`, `warm`,
 * `issueByUrl`, …) — with a custom answer. Every method on the final object records to `.calls`
 * regardless of whether it came from the default table or from `overrides`.
 */
export function fakeGitHub(overrides: Partial<GitHub> = {}): FakeGitHub {
  const calls: FakeGitHubCall[] = [];
  const defaults: GitHub = {
    prByRef: () => null,
    findMergedByTrailer: () => null,
    headRefName: () => undefined,
    prBody: () => undefined,
    reviewState: () => "none",
    autoMergeArmed: () => false,
    readFailed: () => false,
  };
  const merged = { ...defaults, ...overrides } as Record<string, unknown>;
  const recorded = recordingProxyOf(merged, calls);
  return { ...recorded, calls } as FakeGitHub;
}

/** A fake trace gateway (src/lib/trace.ts) that resolves no PR unless `overrides` says otherwise. */
export function fakeTraceGitHub(overrides: Partial<TraceGithub> = {}): TraceGithub {
  return { prView: () => null, ...overrides };
}

/** One answer a live head read gives after update-branch was accepted, in place of the true head: `{ stale }` is a
 *  lagging replica still naming an older head, `"unreadable"` an ok:false read, an `Error` a read that throws. */
export type FakePullHeadRead = { stale: string } | "unreadable" | Error;

export interface FakePullRequestOptions {
  /** The PR's head when the fake is built; its own parent list is `headParents` (default: one unnamed parent). */
  head: string;
  headParents?: readonly string[];
  /** What `PUT pulls/{n}/update-branch` does once accepted: GitHub writes the merge commit `merge` (parents: the head
   *  it was accepted for, then `mainTip`) `lagMs` of simulated time later — and drops it if the head moved first. */
  update: { merge: string; mainTip: string; lagMs: number };
  /** Answers the first live reads after the update was accepted give, before reads name the true head again. */
  readsAfterUpdate?: readonly FakePullHeadRead[];
}

/** W1-T15162 — ONE PULL REQUEST'S HEAD AS GITHUB'S REST API ANSWERS IT, OVER SIMULATED TIME. Update-branch is
 *  asynchronous: it is accepted at once and its merge commit lands later. `wait` is the only clock, so a test drives the
 *  poll's backoff without a real timer. `push` lands someone else's commit (an author, a fix round) at a simulated time.
 *  Every method records to `.calls`, like {@link fakeGitHub}. */
export interface FakePullRequest {
  readonly calls: FakeGitHubCall[];
  /** The true current head (no replica lag), for the test's own assertions. */
  head(): string;
  /** Simulated ms elapsed since the fake was built. */
  now(): number;
  updateBranch(expectedHead: string): "updated" | "head-moved";
  push(sha: string, parents: readonly string[], afterMs?: number): void;
  readLiveState(): { ok: boolean; state?: string; headSha?: string };
  /** `GET git/commits/{sha}`'s parent list; `undefined` for a commit GitHub does not have. */
  readCommitParents(sha: string): readonly string[] | undefined;
  wait(ms: number): Promise<void>;
}

export function fakeGitHubPullRequest(options: FakePullRequestOptions): FakePullRequest {
  const calls: FakeGitHubCall[] = [];
  const parents = new Map<string, readonly string[]>([[options.head, options.headParents ?? [`${options.head}^`]]]);
  let head = options.head;
  let clock = 0;
  let updated = false;
  const afterUpdate = [...(options.readsAfterUpdate ?? [])];
  const events: Array<{ at: number; apply: () => void }> = [];
  const settle = (): void => {
    events.sort((a, b) => a.at - b.at);
    while (events.length > 0 && events[0]!.at <= clock) events.shift()!.apply();
  };
  const land = (sha: string, commitParents: readonly string[]): void => {
    parents.set(sha, commitParents);
    head = sha;
  };
  const pr = {
    head: () => head,
    now: () => clock,
    updateBranch: (expectedHead: string) => {
      settle();
      if (expectedHead !== head) return "head-moved" as const;
      updated = true;
      const { merge, mainTip, lagMs } = options.update;
      events.push({ at: clock + lagMs, apply: () => { if (head === expectedHead) land(merge, [expectedHead, mainTip]); } });
      settle();
      return "updated" as const;
    },
    push: (sha: string, commitParents: readonly string[], afterMs = 0) => {
      events.push({ at: clock + afterMs, apply: () => land(sha, commitParents) });
      settle();
    },
    readLiveState: () => {
      settle();
      const answer = updated ? afterUpdate.shift() : undefined;
      if (answer instanceof Error) throw answer;
      if (answer === "unreadable") return { ok: false };
      return { ok: true, state: "OPEN", headSha: answer === undefined ? head : answer.stale };
    },
    readCommitParents: (sha: string) => parents.get(sha),
    wait: async (ms: number) => {
      clock += ms;
      settle();
    },
  };
  // Recorded on entry, not on return, so a read that throws is still a read the caller made.
  const recorded: Record<string, unknown> = {};
  for (const [method, fn] of Object.entries(pr as unknown as Record<string, AnyFn>)) {
    recorded[method] = (...args: unknown[]) => {
      calls.push({ method, args });
      return fn(...args);
    };
  }
  return { ...recorded, calls } as unknown as FakePullRequest;
}

/** Options for {@link fakeGitDataGitHub}: the one repository it serves, its metadata, and a write to refuse. */
export interface FakeGitDataOptions {
  owner: string;
  repo: string;
  /** The branch whose head tree `file()` reads. */
  fileBranch: string;
  private?: boolean;
  visibility?: string;
  failOn?: RegExp;
  /** The time a new commit gets; without it the history is listed as empty (W1-T18596). */
  nowMs?: () => number;
}

/** A `gh api` call as an argv plus an optional JSON body, the way a transport seam passes it. */
export type FakeGhApi = (args: string[], body?: unknown) => Promise<unknown>;

/**
 * W1-T15465: an in-memory GitHub over the git-data API (repository metadata, refs, commits and
 * trees) for one repository. Every call is recorded; a call matching `failOn` (`METHOD path`) is
 * refused; a ref PATCH without `force=true` that is not a fast forward is refused like GitHub's 422.
 */
export function fakeGitDataGitHub(o: FakeGitDataOptions) {
  const calls: Array<{ args: string[]; body?: unknown }> = [];
  const blobs = new Map<string, string>();
  const refs = new Map<string, string>();
  const commits = new Map<string, { tree: string; parents: string[]; ms?: number }>();
  const trees = new Map<string, Map<string, string>>();
  let n = 0;
  const failOn = { pattern: o.failOn };
  const api: FakeGhApi = async (args, body) => {
    calls.push({ args, ...(body === undefined ? {} : { body }) });
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1]! : "GET";
    const path = args.find((a) => a.startsWith("repos/"))!;
    if (failOn.pattern?.test(`${method} ${path}`)) throw new Error(`HTTP 422: ${method} ${path} refused`);
    const rest = path.slice(`repos/${o.owner}/${o.repo}`.length);
    if (method === "GET" && rest === "") return { private: o.private ?? true, ...(o.visibility === undefined ? { visibility: "private" } : { visibility: o.visibility }) };
    const ref = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (method === "GET" && ref) { const sha = refs.get(ref[1]!); if (!sha) throw new Error("HTTP 404: Not Found"); return { object: { sha } }; }
    const history = /^\/commits\?sha=([^&]+)&until=([^&]+)&per_page=1$/.exec(rest);
    if (method === "GET" && history) {
      let sha = refs.get(history[1]!);
      while (sha !== undefined && !((commits.get(sha)!.ms ?? Infinity) <= Date.parse(history[2]!))) sha = commits.get(sha)!.parents[0];
      return sha === undefined ? [] : [{ sha }];
    }
    const commit = /^\/git\/commits\/(.+)$/.exec(rest);
    if (method === "GET" && commit) return { sha: commit[1], tree: { sha: commits.get(commit[1]!)!.tree } };
    // W1-T18063: a whole tree with each file's blob sha and size, and one blob's content, as GitHub returns them.
    const listed = /^\/git\/trees\/([^?]+)\?recursive=1$/.exec(rest);
    if (method === "GET" && listed) {
      const tree = [...trees.get(listed[1]!)!].map(([file, content]) => {
        const sha = createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");
        blobs.set(sha, content);
        return { path: file, type: "blob", sha, size: Buffer.byteLength(content) };
      });
      return { tree, truncated: false };
    }
    const blob = /^\/git\/blobs\/(.+)$/.exec(rest);
    if (method === "GET" && blob) return { encoding: "base64", content: Buffer.from(blobs.get(blob[1]!)!).toString("base64") };
    if (method === "POST" && rest === "/git/trees") {
      const b = body as { base_tree?: string; tree: Array<{ path: string; content?: string; sha?: null }> };
      const files = new Map(b.base_tree ? trees.get(b.base_tree) : []);
      for (const e of b.tree) {
        if (e.sha !== null) files.set(e.path, e.content!);
        else if (!files.delete(e.path)) throw new Error("HTTP 422: GitRPC::BadObjectState");
      }
      const sha = `tree${++n}`; trees.set(sha, files); return { sha };
    }
    if (method === "POST" && rest === "/git/commits") {
      const b = body as { tree: string; parents: string[] };
      const sha = `commit${++n}`; commits.set(sha, { tree: b.tree, parents: b.parents, ...(o.nowMs === undefined ? {} : { ms: o.nowMs() }) }); return { sha };
    }
    const field = (name: string) => args[args.indexOf(args.find((a) => a.startsWith(`${name}=`))!)]!.slice(name.length + 1);
    if (method === "POST" && rest === "/git/refs") {
      const name = field("ref").replace("refs/heads/", "");
      if (refs.has(name)) throw new Error("HTTP 422: Reference already exists");
      refs.set(name, field("sha")); return {};
    }
    const patch = /^\/git\/refs\/heads\/(.+)$/.exec(rest);
    if (method === "PATCH" && patch) {
      const sha = field("sha");
      const force = args.includes("force=true");
      if (!force && !commits.get(sha)!.parents.includes(refs.get(patch[1]!)!)) throw new Error("HTTP 422: Update is not a fast forward");
      refs.set(patch[1]!, sha); return {};
    }
    throw new Error(`unexpected call ${method} ${path}`);
  };
  const file = (path: string): string | undefined => {
    const head = refs.get(o.fileBranch);
    return head === undefined ? undefined : trees.get(commits.get(head)!.tree)!.get(path);
  };
  return { api, calls, refs, file, failOn };
}

/** One row of the REST pull request list, as far as a list reader looks. */
export interface FakeListedPull {
  number: number;
  state: "open" | "closed";
  merged_at: string | null;
  updated_at?: string;
  head: { ref: string };
}

/**
 * W1-T17125: the REST pull request list of one repository, newest update first and paged as `page` and `per_page` ask.
 * `put` adds or moves a pull request, updated `second` seconds after `startMs`. `asked()` returns and clears the
 * `state:page` of each call since the last one. `answers.before` may answer or throw in the list's place.
 */
export function fakePullRequestList(o: { startMs: number; branch: (number: number) => string }) {
  const at = (second: number) => new Date(o.startMs + second * 1_000).toISOString().replace(".000Z", "Z");
  const pulls = new Map<number, FakeListedPull>();
  const asked: string[] = [];
  const answers: { before?: (call: string) => unknown } = {};
  const put = (number: number, second: number, state: FakeListedPull["state"], merged: boolean) =>
    pulls.set(number, { number, state, merged_at: merged ? at(second) : null, updated_at: at(second), head: { ref: o.branch(number) } });
  const fetch = async (args: string[]): Promise<unknown> => {
    const query = new URL(`https://api.github.com/${args[1]}`).searchParams;
    const [state, page, size] = [query.get("state"), Number(query.get("page")), Number(query.get("per_page"))];
    asked.push(`${state}:${page}`);
    const answer = answers.before?.(`${state}:${page}`);
    if (answer !== undefined) return answer;
    return [...pulls.values()].filter((pull) => pull.state === state)
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "") || a.number - b.number)
      .slice((page - 1) * size, page * size).map((pull) => structuredClone(pull));
  };
  return { pulls, put, answers, fetch, asked: () => asked.splice(0) };
}

/**
 * W1-T19024: the REST answers for one pull request (24088 of `o/r`) and the check runs on its head, a hundred runs a page as
 * GitHub serves them. `total_count` is always the number of `runs`; `pageOf` may serve other pages, such as a listing that
 * moved between two reads. `paths` lists every read in order.
 */
export function fakeHeadChecks<Run>(head: string, runs: readonly Run[],
  pageOf: (page: number) => readonly Run[] = (page) => runs.slice((page - 1) * 100, page * 100)) {
  const paths: string[] = [];
  const read = (args: string[]): unknown => {
    const path = args[1]!;
    paths.push(path);
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/check-runs?")) return { total_count: runs.length, check_runs: pageOf(Number(/&page=(\d+)/.exec(path)?.[1] ?? 1)) };
    if (path.includes("/pulls?")) {
      return [{ number: 24088, html_url: "https://github.com/o/r/pull/24088", updated_at: "2026-12-25T20:30:59Z", state: "open",
        head: { ref: "run-W1-T1-1", sha: head, repo: { full_name: "o/r" } }, base: { repo: { full_name: "o/r" } } }];
    }
    if (path.includes("/pulls/")) return { number: 24088, head: { ref: "run-W1-T1-1", sha: head } };
    return { workflow_runs: [] };
  };
  return { read, paths, checkReads: () => paths.filter((path) => path.includes("/check-runs?")).length };
}
