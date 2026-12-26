// The arm reads a pull request's merge facts again when GitHub has not settled them, or has just refused a merge. A read
// broker answers from its saved copy for GitHub's max-age (60 s), so three re-reads 2 s apart repeated one saved `unknown`
// and held a pull request that GitHub had already settled. A re-read now asks GitHub; a first read may use the copy.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { attemptArmAsync, realArmDepsAsync, REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS as STEP_MS, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { ghBrokerDir, ghBrokerRouteFor } from "#src/lib/gh-read-broker-client.js";
import { GhReadBroker, serveGhReadBroker } from "#src/lib/gh-read-broker.js";
import { MAX_UNIX_SOCKET_PATH_BYTES, shortPathWhenTooLong } from "#src/lib/short-path-root.js";

type Facts = Awaited<ReturnType<NonNullable<ArmDeps<true>["readMergeFacts"]>>>;
const PR = "https://github.com/craigoley/remudero/pull/16251";
const HEAD = "1".repeat(40);
const NEW_HEAD = "2".repeat(40);
const UNKNOWN: Facts = { mergeable: "UNKNOWN", mergeableState: "unknown", behindBy: 0 };
const CLEAN: Facts = { mergeable: "MERGEABLE", mergeableState: "clean", behindBy: 0 };
const refuse = (stderr: string) => { throw Object.assign(new Error("gh failed"), { stderr }); };
const CLEAN_STATUS = "Pull request is in clean status";
const BASE_MOVED = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";

/** An arm whose merge-fact answers come in order, recording which reads asked GitHub and which could use a saved copy. */
function scene(answers: Facts[], over: Partial<ArmDeps<true>> = {}) {
  const asked: string[] = [];
  const calls: string[] = [];
  const slept: number[] = [];
  const name = (opts?: { fresh?: true }) => (opts?.fresh ? "github" : "copy");
  const deps = {
    headSha: (_url: string, opts?: { fresh?: true }) => { asked.push(`head:${name(opts)}`); return HEAD; },
    ledgerLines: () => [],
    readPlanTouch: () => "untouched",
    readMergeFacts: (_url: string, opts?: { fresh?: true }) => { asked.push(name(opts)); return answers.length > 1 ? answers.shift()! : answers[0]!; },
    updateBranch: () => ({ ok: true }),
    armAuto: () => { calls.push("arm"); },
    mergeDirect: () => { calls.push("merge"); },
    disableAuto: () => {}, isMerged: () => false, say: () => {},
    sleep: (ms: number) => { slept.push(ms); },
    ...over,
  } as ArmDeps<true>;
  return { deps, asked, calls, slept };
}
/** Refuses the first `count` calls with `stderr`, then succeeds. */
const refusing = (count: number, stderr: string) => { let calls = 0; return () => { if (++calls <= count) refuse(stderr); }; };

test("arm re-read: a plan pull request held on unknown asks GitHub on each re-read, not on the first read", async () => {
  const s = scene([UNKNOWN], { readPlanTouch: () => "touched" });
  assert.equal((await attemptArmAsync(PR, s.deps, HEAD)).outcome, "plan-pr-held");
  assert.deepEqual(s.asked, ["copy", "github", "github", "github"]);
  assert.deepEqual(s.slept, [STEP_MS, STEP_MS, STEP_MS], "the same three waits as before");
});

test("arm re-read: an unknown direct merge asks GitHub for the head and the facts on each re-read, not on the first read", async () => {
  const s = scene([UNKNOWN, UNKNOWN, CLEAN], { armAuto: () => refuse(CLEAN_STATUS) });
  assert.equal((await attemptArmAsync(PR, s.deps, HEAD)).outcome, "direct-merged");
  assert.deepEqual(s.asked, ["copy", "head:github", "github", "head:github", "github"]);
});

test("arm re-read: a distance from main that was not read is asked of GitHub, not of the copy", async () => {
  const s = scene([{}, {}, CLEAN], { readOwnFiles: () => ({ prFiles: ["src/a.ts"], mainFiles: { files: [], truncated: false } }) });
  assert.equal((await attemptArmAsync(PR, s.deps, HEAD)).outcome, "armed");
  assert.deepEqual(s.asked, ["copy", "github", "github"]);
});

test("arm re-read: after GitHub refuses the merge itself, the first read asks GitHub as well", async () => {
  const unsettled = scene([CLEAN, UNKNOWN, CLEAN], { armAuto: () => refuse("API rate limit exceeded"),
    mergeDirect: refusing(1, "gh: Pull Request is not mergeable (HTTP 405)") });
  assert.equal((await attemptArmAsync(PR, unsettled.deps, HEAD)).outcome, "direct-merged");
  assert.deepEqual(unsettled.asked, ["copy", "github", "github", "copy"], "the last read is the retry's preflight, on the copy just saved");

  const moved = scene([CLEAN, UNKNOWN, CLEAN], { armAuto: () => refuse(CLEAN_STATUS), mergeDirect: refusing(1, BASE_MOVED) });
  assert.equal((await attemptArmAsync(PR, moved.deps, HEAD)).outcome, "direct-merged");
  assert.deepEqual(moved.asked, ["copy", "github", "github", "copy"]);
});

test("arm re-read: an arm that starts over because main moved asks GitHub for the new distance from main", async () => {
  const s = scene([CLEAN], { armAuto: refusing(1, BASE_MOVED),
    readOwnFiles: () => ({ prFiles: ["src/a.ts"], mainFiles: { files: [], truncated: false } }) });
  assert.equal((await attemptArmAsync(PR, s.deps, HEAD)).outcome, "armed");
  assert.deepEqual(s.asked, ["copy", "github"]);
});

/** The production merge-fact and head readers over a real read broker whose GitHub is `answer`. */
async function throughBroker(t: TestContext, pull: () => Record<string, unknown>) {
  const home = mkdtempSync(shortPathWhenTooLong(join(tmpdir(), "rmd-s-"), (base) => join(base, "rmd-s-"),
    (path) => Buffer.byteLength(join(`${path}XXXXXX`, "remudero", "gh-broker", "broker.sock")) <= MAX_UNIX_SOCKET_PATH_BYTES, existsSync));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const saved = process.env.RMD_GH_CACHE_HOME;
  t.after(() => { if (saved === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = saved; });
  process.env.RMD_GH_CACHE_HOME = home;
  const upstream: string[] = [];
  const dir = ghBrokerDir()!;
  const broker = new GhReadBroker(dir, async (args) => {
    if (args[1] === "user") return { stdout: "octo\n", stderr: "", exitCode: 0 };
    const compare = args.some((arg) => arg.includes("/compare/"));
    upstream.push(compare ? "compare" : "pull");
    const body = JSON.stringify(compare ? { behind_by: 0 } : { state: "open", base: { ref: "main" }, ...pull() });
    return { stdout: `HTTP/2.0 200 OK\r\nCache-Control: private, max-age=60\r\n\r\n${body}`, stderr: "", exitCode: 0 };
  }, undefined, async () => {}, () => 1e12);
  const server = await serveGhReadBroker({ dir, broker });
  t.after(() => server.close());
  assert.equal(ghBrokerRouteFor(), server.socketPath, "positive control: this process reads through the broker");
  const { headSha, readMergeFacts } = realArmDepsAsync();
  return { headSha, readMergeFacts: readMergeFacts!, upstream };
}

test("arm re-read: through a real read broker, an unknown that GitHub settles is seen and the pull request merges", async (t) => {
  let settled = false;
  const real = await throughBroker(t, () => ({ head: { sha: HEAD }, mergeable: settled ? true : null, mergeable_state: settled ? "clean" : "unknown" }));
  for (const [kind, over, reads] of [
    ["plan pull request", { readPlanTouch: () => "touched" }, ["pull", "compare"]],
    ["code pull request", { armAuto: () => refuse(CLEAN_STATUS) }, ["pull", "pull", "compare"]],
  ] as Array<[string, Partial<ArmDeps<true>>, string[]]>) {
    settled = false;
    assert.equal((await real.readMergeFacts(PR, { fresh: true })).mergeableState, "unknown");
    real.upstream.length = 0;
    const s = scene([], { headSha: real.headSha, readMergeFacts: real.readMergeFacts, ...over, sleep: async () => {
      settled = true;
      assert.equal((await real.readMergeFacts(PR)).mergeableState, "unknown", "positive control: a plain read repeats the saved copy");
      assert.deepEqual(real.upstream, [], `${kind}: the first read spent nothing at GitHub`);
    } });
    assert.equal((await attemptArmAsync(PR, s.deps, HEAD)).outcome, "direct-merged", kind);
    assert.deepEqual(s.calls, ["merge"], kind);
    assert.deepEqual(real.upstream, reads, `${kind}: what one re-read costs at GitHub`);
  }
});

test("arm re-read: through a real read broker, a head that moved before the re-read is refused, not merged on its saved name", async (t) => {
  let head = HEAD;
  const real = await throughBroker(t, () => ({ head: { sha: head }, mergeable: head === HEAD ? null : true, mergeable_state: head === HEAD ? "unknown" : "clean" }));
  const s = scene([], { armAuto: () => refuse(CLEAN_STATUS), headSha: real.headSha, readMergeFacts: real.readMergeFacts, sleep: () => { head = NEW_HEAD; } });
  const result = await attemptArmAsync(PR, s.deps, HEAD);
  assert.equal(result.outcome, "direct-merge-preflight-refused");
  assert.match(String(result.directMergePreflight?.error), /head moved from 1{40} to 2{40}/);
  assert.deepEqual(s.calls, []);
});
