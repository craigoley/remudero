/**
 * W1-T17725: a page about a fault stays open after the fault is gone, so a person closes it by hand. On 2026-12-21 several
 * of the 94 open ops issues were such pages: an instance that sweeps again, a serve that matches its policy again, and on
 * 2026-12-23 ops 6184, a read model whose last six consistency runs agreed. Each now closes its own page.
 */
import { escalateIntoPrivate } from "#test/helpers/private-escalation-route.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { ResourcePolicyDrift } from "#src/lib/deployer.js";
import { ghIssueGateway, type IssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import type { LivenessInstance, LivenessRow } from "#src/lib/fleet-liveness.js";
import { checkInstanceLiveness, createLivenessPages } from "#src/lib/instance-gateway.js";
import {
  decideAction, ISSUE_REVALIDATION_ACTION_FAILED_STEP, ISSUE_REVALIDATION_VERDICT_STEP, readModelVerdictFromRows, runIssueRevalidationGarden,
  type RevalidationIssue, type RevalidationVerdict,
} from "#src/lib/issue-revalidation-garden.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { realServePolicyDeps, runServePolicyCycle } from "#src/lib/serve-policy-convergence.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

escalateIntoPrivate("craigoley/remudero-console");

const MIN = 60_000;
const NOW = Date.parse("2026-12-23T05:20:00.000Z");
const CONSOLE: LivenessInstance = { name: "console", repo: "craigoley/remudero-console", stateDir: "/unused" };
const iso = (ms: number) => fixedClock(ms).iso();
const sweep = (ms: number): LivenessRow => ({ ts: iso(ms), step: "sweep.summary", run_id: `DAEMON-${ms}` });
const pageUrl = (n: number) => `https://github.com/craigoley/remudero-console/issues/${n}`;
const page = (n: number, taskId: string) => ({
  number: n, html_url: pageUrl(n), state: "open", title: `[BLOCKED] ${taskId}: a page`,
  body: `a page\n\n## Machine fields\n**Class:** BLOCKED\n**Task:** ${taskId}\n**Code-Repository:** craigoley/remudero-console\n`,
});

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t17725-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One gateway life over a GitHub holding `open`. Each `check` judges `rows` at `nowMs` and waits for its closes. */
function gateway(t: TestContext, open: ReturnType<typeof page>[]) {
  const ledgerPath = join(tempDir(t), "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const calls: string[][] = [];
  const fail: { list?: string; close?: string } = {};
  const gh = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "api") {
      if (fail.list) throw new Error(fail.list);
      return JSON.stringify(open);
    }
    if (args[1] === "close") {
      if (fail.close) throw new Error(fail.close);
      open.splice(open.findIndex((i) => i.html_url === args[2]), 1);
      return "";
    }
    if (args[0] === "issue" && args[1] === "create") {
      open.push(page(9001, "FLEET-console"));
      return `${pageUrl(9001)}\n`;
    }
    return "";
  };
  let state = { down: new Set<string>(), pages: createLivenessPages() };
  return {
    calls, fail,
    restart: () => void (state = { down: new Set<string>(), pages: createLivenessPages() }),
    check: (rows: LivenessRow[] | Error, nowMs = NOW) => withLiveWritesAllowed(async () => {
      const [judged] = checkInstanceLiveness([CONSOLE], { ledgerPath, gh, clock: fixedClock(nowMs), ...state,
        readLastRows: () => { if (rows instanceof Error) throw rows; return rows; } });
      await Promise.all(state.pages.closing.values());
      return judged?.state;
    }),
    closes: () => calls.filter((a) => a[0] === "issue" && a[1] === "close"),
    rows: (step: string) => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>).filter((r) => r.step === step),
  };
}

test("W1-T17725 an instance that sweeps again closes its page", async (t) => {
  // The page was opened by an earlier gateway: this one starts with no memory of the outage.
  const g = gateway(t, [page(6434, "FLEET-console"), page(7, "FLEET-site"), page(8, "SERVE-POLICY")]);
  assert.equal(await g.check([sweep(NOW - 2 * MIN)]), "up");
  assert.equal(g.closes().length, 1, "only this instance's page");
  assert.equal(g.closes()[0]![2], pageUrl(6434));
  assert.match(g.closes()[0]!.join(" "), new RegExp(`last sweep ${iso(NOW - 2 * MIN)}`));
  assert.deepEqual(g.rows("escalation.auto_resolved").map((r) => [r.task_id, r.issue_url]), [["FLEET-console", pageUrl(6434)]]);

  // A healthy instance asks GitHub nothing more.
  const asked = g.calls.length;
  await g.check([sweep(NOW - MIN)]);
  assert.equal(g.calls.length, asked);

  // A new outage in the same gateway opens a page, and the next sweep closes that one too.
  assert.equal(await g.check([sweep(NOW - 40 * MIN)]), "down");
  assert.equal(g.closes().length, 1, "a page is not closed while the instance is down");
  assert.equal(await g.check([sweep(NOW + MIN)], NOW + 2 * MIN), "up");
  assert.deepEqual(g.closes().map((a) => a[2]), [pageUrl(6434), pageUrl(9001)]);
});

const DRIFT: ResourcePolicyDrift[] = [{ field: "Memory", expected: 2, actual: 1 }];
type ServeSeams = Parameters<typeof runServePolicyCycle>[0];

/** The serve pass of a host whose last replace failed two hours ago, with its page open. */
function servePass(over: Partial<ServeSeams> = {}, drifts: (ResourcePolicyDrift[] | undefined)[] = [[]]) {
  const rows: Record<string, unknown>[] = [];
  const h = { now: NOW, checkedAt: undefined as number | undefined, failedAt: NOW - 120 * MIN as number | undefined, open: ["https://github.com/o/r/issues/4494"], comments: [] as string[], rows, run: (dryRun = false) =>
    runServePolicyCycle(deps, { imageDriftOnly: true, dryRun }) };
  let read = 0;
  const deps = {
    log: (step: string, data?: Record<string, unknown>) => rows.push({ step, ...data }),
    now: () => h.now, stopPresent: () => false, pausePresent: () => false, serveHandoffInProgress: () => false, serveHealthy: () => true,
    servePolicyLastFailedAtMs: () => h.failedAt,
    servePolicyDrift: () => drifts[Math.min(read++, drifts.length - 1)],
    replaceServe: () => undefined,
    clearServePolicyFailure: () => void (h.failedAt = undefined),
    servePolicyPagesCheckedAtMs: () => h.checkedAt,
    recordServePolicyPagesChecked: (atMs: number) => void (h.checkedAt = atMs),
    forgetServePolicyPagesChecked: () => void (h.checkedAt = undefined),
    closeServePolicyPages: (comment: string, onClosed: (url: string) => void) => { h.comments.push(comment); h.open.splice(0).forEach(onClosed); },
    ...over,
  } as unknown as ServeSeams;
  return h;
}
const settled = (rows: Record<string, unknown>[]) => rows.filter((r) => r.step === "escalation.auto_resolved").map((r) => [r.task_id, r.issue_url]);

test("W1-T17725 a converged serve closes its page", (t) => {
  // No drift is left, whoever repaired it.
  const matched = servePass();
  assert.equal(matched.run().replaced, false);
  assert.match(matched.comments[0]!, /^remudero-serve is healthy and matches its resource policy, mount plan and image\./);
  assert.deepEqual(settled(matched.rows), [["SERVE-POLICY", "https://github.com/o/r/issues/4494"]]);
  matched.run();
  assert.equal(matched.comments.length, 1, "pages just checked are not read again");

  // A page can be open with no failure on record: an older replace dropped the record, or the alert was posted late.
  const orphan = servePass();
  orphan.failedAt = undefined;
  orphan.run();
  assert.deepEqual(settled(orphan.rows), [["SERVE-POLICY", "https://github.com/o/r/issues/4494"]]);
  orphan.open.push("https://github.com/o/r/issues/4495");
  orphan.now = NOW + 24 * 60 * MIN - 1;
  orphan.run();
  assert.equal(orphan.comments.length, 1, "within a day GitHub is asked nothing");
  orphan.now += 1;
  orphan.run();
  assert.deepEqual(settled(orphan.rows).at(-1), ["SERVE-POLICY", "https://github.com/o/r/issues/4495"]);

  // A replace that succeeds after the failed one.
  const replaced = servePass({}, [DRIFT, []]);
  assert.equal(replaced.run().replaced, true);
  assert.match(replaced.comments[0]!, /^remudero-serve was replaced, is healthy and now matches its resource policy, mount plan and image\./);
  assert.equal(replaced.failedAt, undefined);
  assert.equal(settled(replaced.rows).length, 1);

  const unrecorded = servePass({}, [DRIFT, []]);
  unrecorded.failedAt = undefined;
  unrecorded.checkedAt = NOW;
  assert.equal(unrecorded.run().replaced, true);
  assert.equal(settled(unrecorded.rows).length, 1, "a replace always looks for an open page");

  // A dry run writes nothing.
  const dry = servePass();
  dry.run(true);
  assert.deepEqual([dry.comments, dry.rows], [[], []]);

  // The shipped seam finds the page by its task id in the checkout's own repository.
  const root = tempDir(t);
  mkdirSync(join(root, ".remudero"));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, ".remudero", "daemon-instances.yaml"),
    `instances:\n  core:\n    repo: remudero\n    primary: true\n    container_name: remudero-daemon\n    state_dir: ${root}\n`);
  const closed: string[] = [];
  const open: OpenIssue[] = [{ number: 1, url: "u1", title: "t", body: "**Task:** SERVE-POLICY\n" }, { number: 2, url: "u2", title: "t", body: "**Task:** FLEET-site\n" }];
  const asked: string[] = [];
  const seams = (issues: Partial<IssueGateway>, origin = "https://github.com/craigoley/remudero.git\n") => realServePolicyDeps({ installPath: root, stateRoot: root },
    () => origin, (owner, repo) => { asked.push(`${owner}/${repo}`); return Object.assign(issues, { create: issues.create ?? (() => "") }) as IssueGateway; });
  const shipped = seams({ listOpen: () => open, closeWithComment: (url, comment) => void closed.push(`${url} ${comment}`) });
  const named: string[] = [];
  const name = (url: string) => void named.push(url);
  shipped.closeServePolicyPages!("done", name);
  assert.deepEqual([closed, named, asked], [["u1 done"], ["u1"], ["craigoley/remudero"]]);
  assert.equal(shipped.servePolicyPagesCheckedAtMs!(), undefined);
  shipped.recordServePolicyPagesChecked!(NOW);
  assert.equal(shipped.servePolicyPagesCheckedAtMs!(), NOW);
  shipped.forgetServePolicyPagesChecked!();
  assert.equal(shipped.servePolicyPagesCheckedAtMs!(), undefined);
  shipped.forgetServePolicyPagesChecked!(); // nothing left to forget is no error
  assert.throws(() => seams({}).closeServePolicyPages!("done", name), /cannot list or close/);
  assert.doesNotThrow(() => seams({}, "/srv/mirror.git\n").closeServePolicyPages!("done", name), "without a GitHub origin no page was ever opened");
  const unreadable = realServePolicyDeps({ installPath: root, stateRoot: root }, () => { throw new Error("git: index.lock"); });
  assert.throws(() => unreadable.closeServePolicyPages!("done", name), /index\.lock/);
  const nowhere = ghIssueGateway("craigoley", "remudero", { exec: () => "[]", destination: () => ({ outcome: "unfiled", reason: "route unreadable" }) });
  assert.throws(() => seams(nowhere).closeServePolicyPages!("done", name), /route unreadable/, "an unknown destination is not an empty one");
});

const modelRuns = (outcomes: string[]) => outcomes.map((outcome, i) => ({ step: "read_model.consistency", task_id: "READ-MODEL-WORDISLES", ts: iso(NOW - (10 - i) * MIN), outcome }));
const manualIssue = (n: number, taskId: string): RevalidationIssue => ({ number: n, url: pageUrl(n), title: `[MANUAL] ${taskId}: a page`,
  body: `**Class:** MANUAL\n**Task:** ${taskId}\n`, labels: ["needs-human"], createdAt: iso(NOW - 100 * 60 * MIN), updatedAt: iso(NOW - 100 * 60 * MIN) });
/** One revalidation pass over a read model's page and another MANUAL page. */
const gardenPass = async (verdict: RevalidationVerdict, closeFails?: string) => {
  const closes: string[] = [];
  const failures: unknown[] = [];
  const guards: unknown[] = [];
  await runIssueRevalidationGarden({
    policy: () => ({ mode: "act", maxClosesPerPass: 5 }),
    listOpenIssues: async () => [manualIssue(6184, "READ-MODEL-WORDISLES"), manualIssue(5, "some-other-task")],
    listComments: async () => [], referentVerdicts: async () => new Map(), hasReferent: () => false,
    livenessVerdict: () => ({ verdict: "unknown", reason: "n/a" }), readModelVerdict: () => verdict,
    evidence: () => ({ facts: [] }), judge: async () => ({ verdict: "resolved", reason: "a model thinks so", citation: "PR #5 merged" }),
    priorVerdicts: () => new Map(), close: async (url) => { if (closeFails) throw new Error(closeFails); closes.push(url); }, comment: async () => {}, fileConversion: async () => "fb",
    log: (step, extra = {}) => void (step === ISSUE_REVALIDATION_ACTION_FAILED_STEP ? failures.push([extra.issue_number, extra.action, extra.error])
      : step === ISSUE_REVALIDATION_VERDICT_STEP && guards.push([extra.issue_number, extra.action, extra.guard])),
    clock: fixedClock(NOW),
  });
  return { closes, guards, failures };
};

test("W1-T17725 a read model that agrees again closes its page", async () => {
  const agreed = await gardenPass(readModelVerdictFromRows("READ-MODEL-WORDISLES", modelRuns(Array(6).fill("agree"))));
  assert.deepEqual(agreed.closes, [pageUrl(6184)]);
  assert.ok(agreed.guards.some((g) => JSON.stringify(g) === JSON.stringify([5, "refresh", "operator-owned-class"])),
    `another MANUAL page still waits for a person: ${JSON.stringify(agreed.guards)}`);

  // One run that disagreed, or too few runs, closes nothing.
  assert.deepEqual((await gardenPass(readModelVerdictFromRows("READ-MODEL-WORDISLES", modelRuns(["agree", "agree", "diverged", "agree", "agree", "agree"])))).closes, []);
  assert.deepEqual((await gardenPass(readModelVerdictFromRows("READ-MODEL-WORDISLES", modelRuns(["agree"])))).closes, []);
  // A person's newer comment and a question for a person still win.
  const resolved = { verdict: "resolved", reason: "r", citation: "6/6 runs clean" } as const;
  const input = { verdict: resolved, escalationClass: "MANUAL", operatorSpokeLast: false, readModelResolved: true, prior: undefined, nowMs: NOW };
  assert.deepEqual(decideAction(input), { action: "close" });
  assert.deepEqual(decideAction({ ...input, operatorSpokeLast: true }), { action: "keep", guard: "newer-operator-comment" });
  assert.deepEqual(decideAction({ ...input, escalationClass: "GRILL" }), { action: "refresh", guard: "operator-owned-class" });
});

test("W1-T17725 a failed close is retried and a closed page is left alone", async (t) => {
  const g = gateway(t, [page(6434, "FLEET-console")]);
  g.fail.close = "HTTP 502";
  await g.check([sweep(NOW - MIN)]);
  await g.check([sweep(NOW - MIN)]);
  assert.equal(g.closes().length, 2, "tried again on the next check");
  assert.deepEqual(g.rows("escalation.auto_resolve_observation_failed").map((r) => [r.task_id, r.issue_url, r.reason]),
    [["FLEET-console", pageUrl(6434), "HTTP 502"]], "one row while the reason stays the same");
  assert.deepEqual(g.rows("escalation.auto_resolved"), []);
  g.fail.close = undefined;
  await g.check([sweep(NOW - MIN)]);
  assert.equal(g.rows("escalation.auto_resolved").length, 1);
  g.restart();
  await g.check([sweep(NOW - MIN)]);
  assert.equal(g.closes().length, 3, "a page already closed gets no second comment");

  // Each page's failure is ledgered, also when two pages, or two outages, fail for the same reason.
  const again = gateway(t, [page(6434, "FLEET-console")]);
  again.fail.close = "HTTP 502";
  await again.check([sweep(NOW - MIN)]);
  await again.check([sweep(NOW - 40 * MIN)]);
  await again.check([sweep(NOW - MIN)]);
  assert.equal(again.rows("escalation.auto_resolve_observation_failed").length, 2, "a new outage ledgers its own failure");

  let broken = true;
  const flaky = { closeServePolicyPages: (_comment: string, onClosed: (url: string) => void) => { if (broken) throw new Error("HTTP 502"); onClosed("u1"); } };
  const serve = servePass(flaky);
  serve.run();
  assert.deepEqual(serve.rows.map((r) => [r.step, r.task_id, r.reason]), [["escalation.auto_resolve_observation_failed", "SERVE-POLICY", "HTTP 502"]]);
  assert.notEqual(serve.failedAt, undefined, "the failure stays on record, so the next pass asks again");
  broken = false;
  serve.run();
  assert.deepEqual(settled(serve.rows), [["SERVE-POLICY", "u1"]]);
  assert.equal(serve.failedAt, undefined);

  // No failure is on record and the pages were just checked: a replace still makes the next pass try a failed close again.
  broken = true;
  const unrecorded = servePass(flaky, [DRIFT, []]);
  unrecorded.failedAt = undefined;
  unrecorded.checkedAt = NOW;
  assert.equal(unrecorded.run().replaced, true);
  assert.deepEqual(unrecorded.rows.filter((r) => r.step === "escalation.auto_resolve_observation_failed").map((r) => r.reason), ["HTTP 502"]);
  broken = false;
  unrecorded.now += 5 * MIN;
  assert.equal(unrecorded.run().replaced, false);
  assert.deepEqual(settled(unrecorded.rows), [["SERVE-POLICY", "u1"]], "tried again on the next pass, not a day later");
  unrecorded.run();
  assert.equal(settled(unrecorded.rows).length, 1, "a page already closed is left alone");

  // The read model's page is closed by the revalidation pass, which ledgers a failed close and tries it on its next pass.
  const agreed = readModelVerdictFromRows("READ-MODEL-WORDISLES", modelRuns(Array(6).fill("agree")));
  const refused = await gardenPass(agreed, "HTTP 502");
  assert.deepEqual([refused.closes, refused.failures[0]], [[], [6184, "close", "HTTP 502"]]);
  const retried = await gardenPass(agreed);
  assert.deepEqual([retried.closes, retried.failures], [[pageUrl(6184)], []]);

  // Two open pages, and the second close fails: the first is ledgered as closed, and only the second is asked for again.
  const root = tempDir(t);
  const left: OpenIssue[] = [1, 2].map((n) => ({ number: n, url: `u${n}`, title: "t", body: "**Task:** SERVE-POLICY\n" }));
  const comments: string[] = [];
  let refuse = "u2";
  mkdirSync(join(root, ".remudero"));
  writeFileSync(join(root, ".remudero", "daemon-instances.yaml"),
    `instances:\n  core:\n    repo: remudero\n    primary: true\n    container_name: remudero-daemon\n    state_dir: ${root}\n`);
  const shipped = realServePolicyDeps({ installPath: root, stateRoot: root }, () => "https://github.com/craigoley/remudero.git\n",
    () => ({ create: () => "", listOpen: () => [...left], closeWithComment: (url: string) => {
      if (url === refuse) throw new Error("HTTP 502");
      comments.push(url);
      left.splice(left.findIndex((issue) => issue.url === url), 1);
    } }) as IssueGateway);
  const two = servePass({ closeServePolicyPages: shipped.closeServePolicyPages });
  two.run();
  assert.deepEqual(settled(two.rows), [["SERVE-POLICY", "u1"]]);
  refuse = "";
  two.run();
  assert.deepEqual([settled(two.rows).map((r) => r[1]), comments], [["u1", "u2"], ["u1", "u2"]], "one comment on each page");
});

test("W1-T17725 an unknown reading closes nothing", async (t) => {
  const stop = (ms: number): LivenessRow => ({ ts: iso(ms), step: "daemon.stop" });
  const pause = (ms: number): LivenessRow => ({ ts: iso(ms), step: "daemon.pause" });
  const quiet = (ms: number): LivenessRow => ({ ts: iso(ms), step: "daemon.idle_starved.enter" });
  const cases: [string, LivenessRow[] | Error, string | undefined][] = [
    ["an unreadable ledger", new Error("EACCES"), undefined],
    ["a paused instance", [sweep(NOW - 5 * MIN), pause(NOW - MIN)], "up"],
    ["a paused instance that never swept", [pause(NOW - MIN)], "up"],
    ["a stopped instance", [sweep(NOW - 5 * MIN), stop(NOW - MIN)], "held"],
    ["a parked instance", [sweep(NOW - 5 * MIN), quiet(NOW - MIN)], "up"],
  ];
  for (const [name, rows, state] of cases) {
    const g = gateway(t, [page(6434, "FLEET-console")]);
    assert.equal(await g.check(rows), state, name);
    assert.deepEqual(g.calls, [], name);
  }
  const unread = gateway(t, [page(6434, "FLEET-console")]);
  unread.fail.list = "HTTP 403";
  await unread.check([sweep(NOW - MIN)]);
  assert.deepEqual(unread.closes(), []);
  assert.deepEqual(unread.rows("escalation.auto_resolve_observation_failed").map((r) => [r.issue_url, r.reason]), [[null, "HTTP 403"]]);

  const unknown: [string, Partial<ServeSeams>, (ResourcePolicyDrift[] | undefined)[]][] = [
    ["limits", {}, [undefined]],
    ["mounts", { serveMountPlanDrift: () => undefined }, [[]]],
    ["instances", { serveUnmountedInstances: () => undefined }, [[]]],
    ["image", { serveImageDrift: () => ({ kind: "unknown", reason: "no docker" }) }, [[]]],
    ["paused", { pausePresent: () => true }, [[]]],
    ["stop unknown", { stopPresent: undefined }, [[]]],
    ["not running", { serveHealthy: () => false }, [[]]],
    ["health unknown", { serveHealthy: undefined }, [[]]],
  ];
  for (const [name, over, drifts] of unknown) {
    const serve = servePass(over, drifts);
    serve.run();
    assert.deepEqual([serve.comments, serve.rows], [[], []], name);
    assert.notEqual(serve.failedAt, undefined, name);
  }

  // A replace that works while another reading is missing can't say that everything matches.
  let mounts: [] | undefined;
  const partly = servePass({ serveMountPlanDrift: () => mounts }, [DRIFT, [], []]);
  assert.equal(partly.run().replaced, true);
  assert.deepEqual(partly.comments, []);
  assert.notEqual(partly.failedAt, undefined, "the record stays, so a later pass still knows of the page");
  mounts = [];
  partly.run();
  assert.equal(partly.comments.length, 1, "the first pass that reads everything closes the page");
  assert.equal(partly.failedAt, undefined);

  // The same with no failure on record and pages that were just checked.
  mounts = undefined;
  const unrecorded = servePass({ serveMountPlanDrift: () => mounts }, [DRIFT, [], []]);
  unrecorded.failedAt = undefined;
  unrecorded.checkedAt = NOW;
  assert.equal(unrecorded.run().replaced, true);
  assert.deepEqual(unrecorded.comments, []);
  mounts = [];
  unrecorded.run();
  assert.equal(unrecorded.comments.length, 1);
});
