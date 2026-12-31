// W1-T18368: the plan destination's landing pass opens one pull request for what waits, in place of one for each file.
// New review notes and review findings wait for company up to a bound; anything else lands at once and takes them along.
// Git is real, with bare origins; the switch is read the way production reads it (HOME names a fixture config); only
// `gh` is a fake.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { ACTIONS_MINUTES_VERDICT_FILE, GATHER_LONGER_MS } from "#src/lib/actions-minutes.js";
import { newFeedbackIdsOldestFirst } from "#src/lib/auto-triage.js";
import { fixedClock } from "#src/lib/clock.js";
import {
  LANDING_COMPANY_WAIT_MS, feedbackLandingSweepRungs, feedbackRecordDigest, landFeedbackStatusContent, landingIdentity,
  landReviewFindingsAsync, queuedClosureMayWait, reviewFindingsRelPath,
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
  const ssh = join(home, "fixture-ssh");
  writeFileSync(ssh, `#!/bin/sh
for arg do verb="$arg"; done
case "$verb" in
  "git-upload-pack '${OPS.owner}/${OPS.repo}.git'") exec git-upload-pack "${ops.origin.dir}" ;;
  "git-receive-pack '${OPS.owner}/${OPS.repo}.git'") exec git-receive-pack "${ops.origin.dir}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  git(ops.clone.dir, "remote", "set-url", "origin", `git@github.com:${OPS.owner}/${OPS.repo}.git`);
  git(ops.clone.dir, "config", "core.sshCommand", ssh);
  git(ops.clone.dir, "config", "remote.origin.pushurl", `git@github.com:${OPS.owner}/${OPS.repo}.git`);
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });
  const created: string[][] = [];
  const gh = (args: string[]): string => {
    if (args[0] === "api" && args[1] === `repos/${OPS.owner}/${OPS.repo}`) return "true";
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
    stateDir, root, created, rows, opsOrigin: ops.origin.dir, opsClone: ops.clone.dir, publicClone: pub.clone.dir,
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
      const binding = id.startsWith("review-follow-up-") ? `review_follow_up_repository: ${OPS.owner}/${OPS.repo}\n` : "";
      const text = `id: ${id}\nts: ${fixedClock(ts).iso()}\nraw: text of ${id}\nattachments: []\norigin: cli\nstatus: ${status}\n${binding}`;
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
  const abs = join(broken.root, "state", "feedback-landing-pending", rel("incident-fedcba9876543210"));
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

const INCIDENT = "incident-0123456789abcdef";
const OLD_NOTE = `id: ${INCIDENT}\nts: 2026-11-01T00:00:00.000Z\nraw: an old incident\nattachments: []\norigin: cli\nstatus: new\n`;
const closure = (extra = "settled_reason: W1-T4 fixed it\n"): string => OLD_NOTE.replace("status: new", "status: rejected") + extra;

/** A host whose private main holds a new incident, and a way to queue a closure of it as triage does. */
function incidentHost(t: TestContext) {
  const h = host(t);
  const main = (text: string): void => {
    mkdirSync(join(h.opsClone, "plan", "feedback"), { recursive: true });
    writeFileSync(join(h.opsClone, rel(INCIDENT)), text);
    git(h.opsClone, "add", "-A");
    git(h.opsClone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "incident");
    git(h.opsClone, "push", "--quiet", "origin", "HEAD:main");
  };
  main(OLD_NOTE);
  return {
    ...h, main,
    close: (text = closure()) => landFeedbackStatusContent(h.opsClone, rel(INCIDENT), text, { stateRoot: h.root, basis: feedbackRecordDigest(OLD_NOTE) }),
    waiting: () => newFeedbackIdsOldestFirst(h.publicClone),
    file: join(h.root, "state", "feedback-landing-pending", rel(INCIDENT)),
  };
}

test("closures of machine notes wait and land in one pull request", async (t) => {
  const h = incidentHost(t);
  await h.pass();
  h.close();
  h.queue("review-follow-up-o-r-pr2-c0");
  assert.equal((await h.pass(59))?.waiting_for_company, 2, "the closure's own age counts and not the old note's");
  assert.deepEqual(h.landed(), []);
  await h.pass(61);
  assert.deepEqual(h.landed(), [rel(INCIDENT), rel("review-follow-up-o-r-pr2-c0")]);
  assert.equal(h.created.length, 1);
});

test("only a closure with a reason and no person behind it waits", async (t) => {
  const h = incidentHost(t);
  h.close();
  const may = (): boolean => queuedClosureMayWait(h.root, rel(INCIDENT), fixedClock(h.start + MINUTE));
  assert.equal(may(), false, "no daemon has swept here");
  await h.pass();
  assert.equal(may(), true);
  assert.equal(queuedClosureMayWait(h.root, rel(INCIDENT), fixedClock(h.start + 60 * MINUTE)), false, "the daemon's last pass is as old as the wait");
  for (const text of [closure(""), closure("settled_reason: x\nanswered_by: fb-1\n"), closure("settled_reason: x\nthread_id: t-1\n"), OLD_NOTE]) {
    h.close(text);
    assert.equal(may(), false, text);
  }
  assert.equal(queuedClosureMayWait(h.root, rel("incident-ffffffffffffffff")), false, "nothing is queued for this one");
});

test("triage skips a note only while its own closure waits in the queue", async (t) => {
  const h = incidentHost(t);
  assert.deepEqual(h.waiting(), [INCIDENT]);
  h.close();
  assert.deepEqual(h.waiting(), []);
  rmSync(h.file);
  assert.deepEqual(h.waiting(), [INCIDENT], "the queued closure is gone");

  h.close();
  const stuck = (Date.now() - 4 * 60 * MINUTE) / 1000;
  utimesSync(h.file, stuck, stuck);
  assert.deepEqual(h.waiting(), [INCIDENT], "a closure that never lands gives its note back");

  h.close();
  writeFileSync(h.file, "status: [\n");
  assert.deepEqual(h.waiting(), [INCIDENT], "a closure that can't be read holds nothing");

  h.close();
  h.main(OLD_NOTE.replace("an old incident", "an old incident that came back"));
  assert.deepEqual(h.waiting(), [INCIDENT], "the note changed after triage read it");
});
