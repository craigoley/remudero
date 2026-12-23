// W1-T18368: the plan destination's landing pass opens one pull request for what waits, in place of one for each file.
// New review notes and review findings wait for company up to a bound; anything else lands at once and takes them along.
// Git is real, with bare origins; the switch is read the way production reads it (HOME names a fixture config); only
// `gh` is a fake.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { ACTIONS_MINUTES_VERDICT_FILE, GATHER_LONGER_MS } from "#src/lib/actions-minutes.js";
import { fixedClock } from "#src/lib/clock.js";
import {
  LANDING_COMPANY_WAIT_MS, feedbackLandingSweepRungs, landFeedbackStatusContent, landingIdentity, landReviewFindingsAsync,
  reviewFindingsRelPath,
} from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { originWithClone } from "#test/helpers/git-repo.js";

const OPS = { owner: "zz-private-owner", repo: "zz-private-plan" };
const FEEDBACK = landingIdentity({ family: "feedback", targetRepository: OPS, sourceRepository: OPS }).branch;
const FINDINGS = landingIdentity({ family: "review-findings", targetRepository: OPS, sourceRepository: OPS }).branch;
const HEAD = "ab".repeat(20);
const FINDINGS_FILE = reviewFindingsRelPath(7, HEAD);
const MINUTE = 60_000;

const rel = (id: string): string => `plan/feedback/${id}.yaml`;
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

function host(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w18368-`));
  const root = join(home, "Remudero");
  const stateDir = join(root, "state");
  mkdirSync(join(root, "repos"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: `${OPS.owner}/${OPS.repo}`, kinds: ["feedback"] }));
  const pub = originWithClone(join(root, "repos", "remudero"), { scope: t });
  const ops = originWithClone(join(root, "repos", OPS.repo), { scope: t });
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });
  const created: string[][] = [];
  const gh = (args: string[]): string => {
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "pr" && args[1] === "create") {
      created.push(args);
      return "https://github.com/zz-private-owner/zz-private-plan/pull/77\n";
    }
    throw new Error(`unexpected gh call: ${JSON.stringify(args)}`);
  };
  const start = Date.now();
  const rows: Array<Record<string, unknown>> = [];
  const on = (origin: string, branch: string): string[] =>
    git(origin, "for-each-ref", `refs/heads/${branch}`) === "" ? [] : git(origin, "diff", "--name-only", `main...${branch}`).split("\n").filter(Boolean);
  return {
    stateDir, root, created, rows, opsOrigin: ops.origin.dir,
    /** The daemon's pass, `minutes` after the fixture began. */
    pass: async (minutes = 0) => {
      const rungs = feedbackLandingSweepRungs(pub.clone.dir, {
        log: (step, extra) => rows.push({ step, ...extra }), stateRoot: root, planDestinationStateDir: stateDir, clock: fixedClock(start + minutes * MINUTE),
        gh, planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }),
      } as Parameters<typeof feedbackLandingSweepRungs>[1]);
      await withLiveWritesAllowed(() => rungs.perPoll());
      return rows.filter((row) => row.plan_destination === "destination").at(-1);
    },
    queue: (id: string, status = "new", ts = start) => {
      const text = `id: ${id}\nts: ${fixedClock(ts).iso()}\nraw: text of ${id}\nattachments: []\norigin: cli\nstatus: ${status}\n`;
      assert.deepEqual(landFeedbackStatusContent(ops.clone.dir, rel(id), text, { stateRoot: root }).queued, [rel(id)]);
    },
    findings: (minutes = 0, content = "# findings\n") => withLiveWritesAllowed(() => landReviewFindingsAsync(stateDir, { prNumber: 7, headSha: HEAD, content },
      { gh, ghAsync: async (args) => gh(args), clock: fixedClock(start + minutes * MINUTE), planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }) })),
    landed: (branch = FEEDBACK) => on(ops.origin.dir, branch),
    public: () => git(pub.origin.dir, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
    start,
  };
}

test("new review notes and review findings wait, then land in one pull request", async (t) => {
  const h = host(t);
  await h.pass(); // the daemon sweeps this state directory, so findings may wait for it
  h.queue("review-follow-up-o-r-pr2-c0");
  h.queue("review-follow-up-o-r-pr1-c0");
  assert.deepEqual((await h.findings()).queued, [FINDINGS_FILE]);

  const waiting = await h.pass(59);
  assert.deepEqual([waiting?.waiting_for_company, h.landed(), h.created.length], [3, [], 0]);
  assert.ok(Number(waiting?.waiting_oldest_ms) >= 59 * MINUTE - 1);

  await h.pass(61);
  assert.deepEqual(h.landed(), [rel("review-follow-up-o-r-pr1-c0"), rel("review-follow-up-o-r-pr2-c0"), FINDINGS_FILE]);
  assert.equal(h.created.length, 1);
  const body = h.created[0]!.join("\n");
  for (const path of h.landed()) assert.ok(body.includes(` in ${path}`), `the pull request proves ${path}`);
  assert.deepEqual([h.landed(FINDINGS), h.public()], [[], "main"], "no second pull request, and nothing private in the public repository");
  assert.equal(LANDING_COMPANY_WAIT_MS, 60 * MINUTE);
});

test("W1-T18358 criterion 8: the shared landing waits longer while the month is over, and a request still lands at once", async (t) => {
  const over = (h: ReturnType<typeof host>) => writeFileSync(join(h.stateDir, ACTIONS_MINUTES_VERDICT_FILE), JSON.stringify({ atMs: h.start, over: true }));
  const h = host(t);
  over(h);
  h.queue("review-follow-up-o-r-pr2-c0");
  assert.equal((await h.pass(61))?.waiting_for_company, 1);
  await h.pass(GATHER_LONGER_MS / MINUTE + 1);
  assert.deepEqual(h.landed(), [rel("review-follow-up-o-r-pr2-c0")]);

  const asked = host(t);
  over(asked);
  asked.queue("review-follow-up-o-r-pr2-c0");
  asked.queue("fb-0000000000001-aaaaaa");
  await asked.pass(1);
  assert.equal(asked.landed().length, 2);
});

test("a person's request, an incident or an answer lands at once and takes the waiting files along", async (t) => {
  for (const [id, status] of [["fb-0000000000001-aaaaaa", "new"], ["incident-fedcba9876543210", "new"], ["review-follow-up-o-r-pr9-c0", "rejected"]] as const) {
    const h = host(t);
    await h.pass();
    h.queue("review-follow-up-o-r-pr2-c0");
    await h.findings();
    await h.pass(1);
    assert.deepEqual(h.landed(), []);
    h.queue(id, status);
    await h.pass(2);
    assert.deepEqual(h.landed(), [rel(id), rel("review-follow-up-o-r-pr2-c0"), FINDINGS_FILE].sort());
    assert.equal(h.created.length, 1);
  }
});

test("a note that is written again keeps its age, and one that can't be read never holds the others", async (t) => {
  const h = host(t);
  h.queue("review-follow-up-o-r-pr2-c0", "new", h.start - 61 * MINUTE);
  await h.pass();
  assert.deepEqual(h.landed(), [rel("review-follow-up-o-r-pr2-c0")], "its own time counts, not the file's");

  const broken = host(t);
  broken.queue("review-follow-up-o-r-pr2-c0");
  const abs = join(broken.root, "state", "feedback-landing-pending", rel("review-follow-up-o-r-pr0-c0"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, "status: [\n");
  assert.equal((await broken.pass())?.waiting_for_company, undefined);
});

test("findings leave the queue once main holds them", async (t) => {
  const h = host(t);
  await h.pass();
  assert.deepEqual((await h.findings()).queued, [FINDINGS_FILE]);
  await h.pass(61);
  assert.deepEqual(h.landed(), [FINDINGS_FILE]);
  git(h.opsOrigin, "update-ref", "refs/heads/main", `refs/heads/${FEEDBACK}`);
  const queued = join(h.root, "state", "feedback-landing-pending", FINDINGS_FILE);
  assert.ok(existsSync(queued));
  await h.pass(62);
  assert.equal(existsSync(queued), false);
});

test("findings land at once where no daemon has swept lately, and a refused file is never queued", async (t) => {
  const h = host(t);
  assert.equal((await h.findings()).landed, true, "a review run by hand on a host with no daemon");
  assert.deepEqual(h.landed(FINDINGS), [FINDINGS_FILE]);

  const stale = host(t);
  await stale.pass();
  assert.equal((await stale.findings(60)).landed, true, "the daemon's last pass is as old as the wait");

  const leaky = host(t);
  await leaky.pass();
  const refused = await leaky.findings(0, `token ghp_${"a".repeat(24)}\n`);
  assert.deepEqual([refused.landed, refused.queued, refused.refused?.[0]?.path], [false, undefined, FINDINGS_FILE]);
});
