/**
 * W1-T15511: concurrent ops-task reviews land their private findings on ONE shared landing branch, force-replaced with
 * the union of what it carries. A landing that lost its lease re-derived the union once and then gave up, and a remote
 * "cannot lock ref" rejection (the same lost race) was not re-derived at all, so the Azure host ledgered 45
 * `review.record_write_failed` rows in three days and those reviews' findings never landed. A landing now re-derives and
 * retries for as long as each loss shows the race moved, and a genuine failure is still returned with its own reason.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

import { publishOpsReviewFindings, type OpsReviewRecord } from "#src/cli/commands/review.js";
import {
  contentionBackoffMs, landingContentionMark, landingIdentity, landReviewFindingsAsync, lockHolderMark, reviewFindingsRelPath,
  type LandReviewFindingsOpts,
} from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { originWithClone } from "#test/helpers/git-repo.js";

const execFileAsync = promisify(execFile);
const OPS = { owner: "fixture", repo: "remudero-ops" };
const BRANCH = landingIdentity({ family: "review-findings", targetRepository: OPS, sourceRepository: OPS }).branch;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const GREEN = { ok: true, failures: [], unreadable: [] };

/** One host: `<root>/state` names the private repository, whose shared checkout and bare origin sit under `<root>/repos`. */
function host(t: TestContext) {
  const root = makeTempDir("w15511-host");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(root, "repos"), { recursive: true });
  const { origin, clone } = originWithClone(join(root, "repos", OPS.repo), { scope: t });
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: `${OPS.owner}/${OPS.repo}`, kinds: ["decision"] }));
  return { root, stateDir, origin: origin.dir, checkout: clone.dir };
}

function fakeGh() {
  const answer = (args: string[]): string => {
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "pr" && args[1] === "create") return "https://github.com/fixture/remudero-ops/pull/7\n";
    if (args[0] === "api") return "{}";
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh: answer, ghAsync: async (args: string[]) => answer(args) };
}

/** The real git in `dir`, with `fail` able to answer a call in its place; counts every push. */
function gitIn(dir: string, fail: (args: string[]) => Error | undefined = () => undefined) {
  const seen = { pushes: 0, lostPushes: 0, fetches: 0 };
  const gitAsync = async (args: string[], o?: { env?: NodeJS.ProcessEnv }): Promise<string> => {
    if (args[0] === "push") seen.pushes++;
    if (args[0] === "fetch") seen.fetches++;
    const injected = fail(args);
    if (injected) throw injected;
    try {
      return (await execFileAsync("git", ["-C", dir, ...args], { encoding: "utf8", env: o?.env ?? GIT_ENV })).stdout;
    } catch (error) {
      if (args[0] === "push") seen.lostPushes++;
      throw error;
    }
  };
  return { seen, gitAsync };
}

const tipFiles = (bare: string): string[] =>
  execFileSync("git", ["-C", bare, "ls-tree", "-r", "--name-only", BRANCH], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter(Boolean).sort();

const findings = (n: number) => ({ prNumber: 21000 + n, headSha: `${n}`.padStart(2, "0").repeat(20), content: `# findings ${n}\n` });

test("W1-T15511 criterion 1: N review-findings landings racing on one shared branch all land every review's findings", async (t) => {
  const h = host(t);
  const gh = fakeGh();
  const git = gitIn(h.checkout);
  const inputs = Array.from({ length: 8 }, (_, i) => findings(i + 1));
  // The default wait and jitter are the real timer and Math.random.
  const results = await withLiveWritesAllowed(() => Promise.all(inputs.map((input) =>
    landReviewFindingsAsync(h.stateDir, input, { ...gh, destinationGit: () => git.gitAsync, planPrPreflight: async () => GREEN }))));
  assert.deepEqual(results.map((r) => [r.landed, r.error]), inputs.map(() => [true, undefined]), JSON.stringify(results.map((r) => r.error)));
  assert.deepEqual(tipFiles(h.origin), inputs.map((i) => reviewFindingsRelPath(i.prNumber, i.headSha)).sort(),
    "THE CLAIM: the shared branch carries every racing review's findings, none lost to a concurrent landing");
  assert.ok(git.seen.lostPushes > 0, `positive control: the landings really raced (${JSON.stringify(git.seen)})`);
});

test("W1-T15511 criterion 2: a remote 'cannot lock ref' rejection is a lost lease, re-derived over the new tip", async (t) => {
  const h = host(t);
  let rejected = false;
  const git = gitIn(h.checkout, (args) => {
    if (args[0] !== "push" || rejected) return undefined;
    rejected = true;
    return new Error(`Command failed: git ${args.join(" ")}\nTo github.com:fixture/remudero-ops.git\n ! [remote rejected] ${BRANCH} -> ${BRANCH} ` +
      `(cannot lock ref 'refs/heads/${BRANCH}': is at 3120772756aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa but expected f6be3fb7bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb)\n` +
      "error: failed to push some refs");
  });
  const waits: number[] = [];
  const input = findings(1);
  const result = await withLiveWritesAllowed(() => landReviewFindingsAsync(h.stateDir, input,
    { ...fakeGh(), destinationGit: () => git.gitAsync, planPrPreflight: async () => GREEN, wait: async (ms) => { waits.push(ms); } }));
  assert.equal(result.landed, true, String(result.error));
  assert.ok(result.leaseMoved, "THE CLAIM: the rejection was taken as a lost lease and the union re-derived in the same attempt");
  assert.deepEqual(waits, [], "the re-derivation needed no second attempt");
  assert.deepEqual(tipFiles(h.origin), [reviewFindingsRelPath(input.prNumber, input.headSha)]);
});

test("W1-T15511 criterion 3: a failure that is not contention is returned once, with its real reason, and ledgered", async (t) => {
  const h = host(t);
  const git = gitIn(h.checkout, (args) => args[0] === "push"
    ? new Error(`Command failed: git push\n ! [remote rejected] ${BRANCH} -> ${BRANCH} (pre-receive hook declined)`) : undefined);
  const waits: number[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const opts: LandReviewFindingsOpts = { ...fakeGh(), destinationGit: () => git.gitAsync, planPrPreflight: async () => GREEN, wait: async (ms) => { waits.push(ms); } };
  const record = { version: 1, task_id: "W1-T15511", pr_url: "https://github.com/fixture/remudero/pull/1", head_sha: "ef".repeat(20),
    state: "failure", review_decision_digest: "d", criteria: [], reasons: ["r"], findings: [] } as unknown as OpsReviewRecord;
  const outcome = await withLiveWritesAllowed(() => publishOpsReviewFindings(h.stateDir, record, { prNumber: 1, capped: false },
    (step, extra) => rows.push({ step, ...extra }), (dir, input) => landReviewFindingsAsync(dir, input, opts)));
  assert.equal(outcome, "refused");
  assert.equal(git.seen.pushes, 1, "THE CLAIM: a hook's refusal is not retried");
  assert.deepEqual(waits, []);
  assert.equal(rows[0]?.step, "review.record_write_failed");
  assert.match(String(rows[0]?.reason), /pre-receive hook declined/, "the row carries the real reason");
});

test("W1-T15511 criterion 4: a lost lease whose tip never moves is retried once and then returned as not progressing", async (t) => {
  const h = host(t);
  const git = gitIn(h.checkout, (args) => args[0] === "push"
    ? new Error(`Command failed: git ${args.join(" ")}\n ! [rejected] ${BRANCH} -> ${BRANCH} (stale info)`) : undefined);
  const waits: number[] = [];
  const result = await withLiveWritesAllowed(() => landReviewFindingsAsync(h.stateDir, findings(2),
    { ...fakeGh(), destinationGit: () => git.gitAsync, planPrPreflight: async () => GREEN, wait: async (ms) => { waits.push(ms); }, random: () => 0.5 }));
  assert.equal(result.landed, false);
  assert.match(String(result.error), /refused to force-replace .*the race did not move between two attempts \(lease:absent\)/s);
  assert.deepEqual(waits, [100], "THE CLAIM: retried while the race moved, stopped when it stood still");
  assert.equal(git.seen.pushes, 4, "two attempts, each re-deriving once");
});

test("W1-T15511 criterion 5: a local ref lock held by a concurrent fetch waits and retries; a stuck lock is returned", async (t) => {
  const h = host(t);
  const lock = join(h.checkout, ".git", "refs", "remotes", "origin", "main.lock");
  const lockError = () => new Error(`Command failed: git fetch origin --quiet\nerror: cannot lock ref 'refs/remotes/origin/main': ` +
    `Unable to create '${lock}': File exists.`);
  let fetchFailures = 1;
  const released = gitIn(h.checkout, (args) => args[0] === "fetch" && fetchFailures-- > 0 ? lockError() : undefined);
  const waits: number[] = [];
  const opts = (gitAsync: typeof released.gitAsync): LandReviewFindingsOpts =>
    ({ ...fakeGh(), destinationGit: () => gitAsync, planPrPreflight: async () => GREEN, wait: async (ms) => { waits.push(ms); } });
  const landed = await withLiveWritesAllowed(() => landReviewFindingsAsync(h.stateDir, findings(3), opts(released.gitAsync)));
  assert.equal(landed.landed, true, String(landed.error));
  assert.equal(waits.length, 1, "THE CLAIM: the lock's holder finished, so the landing waited and landed");
  // A lock that the same holder still has on the next attempt is stale: returned with git's own reason.
  writeFileSync(lock, "");
  waits.length = 0;
  const stuck = gitIn(h.checkout, (args) => args[0] === "fetch" ? lockError() : undefined);
  const refused = await withLiveWritesAllowed(() => landReviewFindingsAsync(h.stateDir, findings(4), opts(stuck.gitAsync)));
  assert.equal(refused.landed, false);
  assert.match(String(refused.error), /File exists.*the race did not move between two attempts \(held:/s);
  assert.equal(waits.length, 1);
  rmSync(lock);
});

test("W1-T15511: the contention mark, the lock holder and the backoff", (t) => {
  const dir = makeTempDir("w15511-lock");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = join(dir, "main.lock");
  writeFileSync(lock, "");
  assert.equal(lockHolderMark(lock), lockHolderMark(lock), "a held lock reads the same holder twice");
  rmSync(lock);
  assert.notEqual(lockHolderMark(lock), lockHolderMark(lock), "a released lock is a new mark every time");
  writeFileSync(join(dir, "file"), "");
  assert.match(lockHolderMark(join(dir, "file", "x.lock")), /^unreadable:/, "a lock path that cannot be read is a stable mark");
  assert.equal(landingContentionMark({ landed: true, files: [] }), undefined);
  assert.equal(landingContentionMark({ landed: false, files: [], error: "boom" }), undefined);
  assert.equal(landingContentionMark({ landed: false, files: [], lostRace: { leasedTip: "abc" } }), "lease:abc");
  assert.equal(landingContentionMark({ landed: false, files: [], error: "error: cannot lock ref 'refs/remotes/origin/main': is at 1234 but expected 5678" }),
    "moved:refs/remotes/origin/main:1234");
  assert.equal(landingContentionMark({ landed: false, files: [], error: "cannot lock ref 'r': Unable to create '/l.lock': File exists." }, () => "h"),
    "held:/l.lock:h");
  assert.equal(contentionBackoffMs(0, () => 0.5), 100);
  assert.equal(contentionBackoffMs(9, () => 0), 1600);
});
