import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import { ingestWorkflowAlerts } from "#src/lib/workflow-alert-intake.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error -- plain JavaScript sweep report producer.
import { headerLines, renderReport } from "#scripts/clock-sweep.mjs";
// @ts-expect-error -- plain JavaScript workflow entry point.
import { deliverNewDrift, issueFor, parseNewDrift } from "#scripts/clock-sweep-deliver.mjs";
// @ts-expect-error -- plain JavaScript workflow entry point.
import { deliver, main, markerFor, resolve } from "#scripts/needs-human-issue.mjs";

// Direct fake-gh cases model workflow delivery; the shipped CLI case opts out explicitly.
let priorGithubActions: string | undefined;
beforeEach(() => {
  priorGithubActions = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = "true";
});
afterEach(() => {
  if (priorGithubActions === undefined) delete process.env.GITHUB_ACTIONS;
  else process.env.GITHUB_ACTIONS = priorGithubActions;
});

type Issue = { number: number; title: string; body: string | null; labels: string[]; pull_request?: object };
type Call = string[];

const JOB = "mutation-nightly";
const FLAT = "a-flat-suite";
const NESTED = "learning/a-nested-suite";
const LAST = "another-flat-suite";

/** The report the sweep itself prints when each named suite starts to drift, its fuse rising by 7. */
function sweepReport(suites: string[]): string {
  const drift = suites.map((suite, i) => ({ suite, fuse: 7 * (i + 1), titles: [`a case in ${suite}`], detail: `detail of ${suite}` }));
  return [
    ...headerLines(suites, suites),
    ...renderReport({ drift, newDrift: drift, unreached: [], runnable: suites, staleExclusions: [], ceiling: 0, ok: false }),
  ].join("\n");
}

const other = (number: number): Issue => ({ number, title: "t", body: `${markerFor("elsewhere")}\n`, labels: ["needs-human"] });

/** `count` open issues, newest first, with the wanted marker on the oldest one, number 1. */
function openIssues(count: number, source: string, labels = ["needs-human"]): Issue[] {
  const rest = Array.from({ length: count - 1 }, (_, i) => other(count - i));
  return [...rest, { number: 1, title: "t", body: `${markerFor(source)}\n`, labels }];
}

/** A fake `gh` over those issues: `issue list` stops at its limit, `api --paginate` follows every page or fails at one. */
function fakeGh(issues: Issue[], opts: { failPage?: number; paged?: string } = {}) {
  const calls: Call[] = [];
  const exec = (_file: string, args: Call): string => {
    calls.push(args.filter((arg, index) => arg !== "--repo" && args[index - 1] !== "--repo"));
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const labelled = (label: string | null | undefined) => issues.filter((i) => !label || i.labels.includes(label));
    if (args[0] === "issue" && args[1] === "list") {
      const listed = labelled(flag("--label")).filter((i) => !i.pull_request).slice(0, Number(flag("--limit")));
      return JSON.stringify(listed.map(({ number, body, title }) => ({ number, body, title })));
    }
    if (args[0] === "api") {
      assert.ok(args.includes("--paginate"), "every page is asked for");
      if (opts.paged !== undefined) return opts.paged;
      const query = new URL(args.find((a) => a.startsWith("repos/"))!, "https://api.example.invalid/").searchParams;
      assert.equal(query.get("state"), "open");
      const rows = labelled(query.get("labels"));
      if (opts.failPage && rows.length > (opts.failPage - 1) * Number(query.get("per_page"))) {
        throw new Error(`Command failed: gh api\ngh: HTTP 502 on page ${opts.failPage}`);
      }
      return rows.map(({ number, body, title, pull_request = null }) => `${JSON.stringify({ number, body, title, pull_request })}\n`).join("");
    }
    return args[1] === "create" ? "https://github.com/o/r/issues/900\n" : "";
  };
  return { calls, exec, writes: () => calls.filter((a) => a[0] === "issue" && a[1] !== "list").map((a) => a.slice(1, 3).join(" ")) };
}

const alert = { source: JOB, title: "t", body: "b" };

/** Run the shipped command line on a fake `gh`, and return its exit code, its messages and its writes. */
function cli(gh: ReturnType<typeof fakeGh>, args: string[]) {
  const said: string[] = [];
  const say = (m: string) => said.push(m);
  const code: number = main({
    argv: [...args, "--repo", "o/r"], env: {}, log: say, error: say,
    deliverFn: (a: object) => deliver(a, gh.exec), resolveFn: (a: object) => resolve(a, gh.exec),
  });
  return { code, said: said.join("\n"), writes: gh.writes() };
}
const RAISE = ["--source", JOB, "--title", "t"];
const RESOLVE = ["--resolved", "--source", JOB];

test("W1-T13404 criterion 1: a nested suite and every suite listed after it are delivered", () => {
  const reportText = sweepReport([FLAT, NESTED, LAST]);
  const entries = parseNewDrift(reportText) as Array<{ suite: string; fuse: number; detail: string }>;
  assert.deepEqual(entries.map(({ suite, fuse }) => [suite, fuse]), [[FLAT, 7], [NESTED, 14], [LAST, 21]]);
  for (const { suite, detail } of entries) {
    assert.ok(detail.startsWith(`  test/${suite}.test.ts\n    fails by`), `${suite} has its own block`);
    assert.deepEqual([FLAT, NESTED, LAST].filter((s) => detail.includes(`detail of ${s}`)), [suite]);
  }

  const gh = fakeGh([]);
  const quiet = () => {};
  assert.equal(deliverNewDrift({ reportText, deliverFn: (a: object) => deliver(a, gh.exec), env: {}, log: quiet, error: quiet }), 0);
  const created = gh.calls.filter((a) => a[1] === "create");
  assert.deepEqual(created.map((a) => a[a.indexOf("--title") + 1]), [
    `clock-sweep: ${FLAT} drifts on the wall clock (fails by +7 days)`,
    `clock-sweep: ${NESTED} drifts on the wall clock (fails by +14 days)`,
    `clock-sweep: ${LAST} drifts on the wall clock (fails by +21 days)`,
  ]);
  assert.ok(created[1]![created[1]!.indexOf("--body") + 1]!.startsWith("<!-- needs-human:clock-sweep:learning:a-nested-suite -->\n"));

  // The next sweep finds that thread by the same marker.
  const again = fakeGh([{ number: 5, title: "t", body: `${markerFor("clock-sweep:learning:a-nested-suite")}\n`, labels: [] }]);
  assert.equal(deliver({ ...issueFor(entries[1], {}), anyLabel: true }, again.exec).number, 5);
});

test("W1-T13404 criterion 1: a hosted sweep queues every suite, and the daemon's intake opens one issue for each", async (t) => {
  const { dir } = ownedFixtureDir(t, "nested-suite-alerts");
  const file = join(dir, "rmd-workflow-alerts.jsonl");
  const errors: string[] = [];
  const code = deliverNewDrift({
    reportText: sweepReport([FLAT, NESTED, LAST]),
    env: { RMD_WORKFLOW_ALERT_FILE: file, GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1" },
    log: () => {}, error: (m: string) => errors.push(m),
  });
  assert.deepEqual([code, errors], [0, []]);
  const archived = spawnSync("python3", ["-I", "-c", "import sys,zipfile; zipfile.ZipFile(sys.argv[1],'w').write(sys.argv[2],'rmd-workflow-alerts.jsonl')", join(dir, "a.zip"), file]);
  assert.equal(archived.status, 0, String(archived.stderr));

  const sha = "a".repeat(40);
  const created: Array<{ title: string; body: string }> = [];
  await ingestWorkflowAlerts({
    owner: "o", repo: "r", stateDir: dir, destination: () => ({ outcome: "named", repository: "o/private" }),
    readText: async ([, path]) => !path!.includes("/actions/artifacts") ? "[]" : JSON.stringify({ artifacts: [{ id: 1, name: "rmd-workflow-alerts", expired: false, size_in_bytes: 1000,
      created_at: "2026-12-01T00:00:00Z", workflow_run: { id: 42, head_branch: "main", head_sha: sha } }] }),
    readJson: async ([, path]) => path === "repos/o/private" ? { private: true, full_name: "o/private" } : {
      id: 42, path: ".github/workflows/clock-sweep.yml", head_sha: sha, head_branch: "main", event: "schedule", run_number: 7,
      run_attempt: 1, status: "completed", repository: { full_name: "o/r" }, head_repository: { full_name: "o/r" } },
    readZip: async () => readFileSync(join(dir, "a.zip")),
    makeIssues: () => ({
      listOpen: async () => [], listRecentlyClosed: async () => [],
      create: async (title: string, body: string) => { created.push({ title, body }); return `https://github.com/o/private/issues/${created.length}`; },
    }) as unknown as AsyncIssueGateway,
  });
  assert.deepEqual(created.map(({ title, body }) => [title, body.split("\n")[0]]), [
    [`clock-sweep: ${FLAT} drifts on the wall clock (fails by +7 days)`, `<!-- needs-human:clock-sweep:${FLAT} -->`],
    [`clock-sweep: ${NESTED} drifts on the wall clock (fails by +14 days)`, "<!-- needs-human:clock-sweep:learning:a-nested-suite -->"],
    [`clock-sweep: ${LAST} drifts on the wall clock (fails by +21 days)`, `<!-- needs-human:clock-sweep:${LAST} -->`],
  ]);
});

test("W1-T13404 criterion 2: delivery and recovery find the record behind 100 newer issues", () => {
  const raised = cli(fakeGh(openIssues(101, JOB)), RAISE);
  assert.equal(raised.code, 0, raised.said);
  assert.deepEqual(raised.writes, ["comment 1"]);

  const closed = cli(fakeGh(openIssues(101, JOB)), RESOLVE);
  assert.equal(closed.code, 0, closed.said);
  assert.deepEqual(closed.writes, ["comment 1", "close 1"]);

  // Past the 1000 results a GitHub search returns, and past the unfiltered lookup's own first read.
  assert.deepEqual(cli(fakeGh(openIssues(1201, JOB)), RAISE).writes, ["comment 1"]);
  const suite = fakeGh(openIssues(1201, `clock-sweep:${FLAT}`, []));
  assert.equal(deliver({ ...alert, source: `clock-sweep:${FLAT}`, anyLabel: true }, suite.exec).number, 1);
  const family = cli(fakeGh(openIssues(1201, `clock-sweep:${FLAT}`, [])), ["--resolved", "--source", "clock-sweep"]);
  assert.equal(family.code, 0, family.said);
  assert.deepEqual(family.writes, ["comment 1", "close 1"]);
});

test("W1-T13404 criterion 2: the paged read keeps the label filter and leaves out pull requests", () => {
  const marked = { title: "t", body: `${markerFor(JOB)}\n` };
  const issues: Issue[] = [
    { number: 301, ...marked, labels: ["another"] },
    { number: 300, ...marked, labels: ["needs-human"], pull_request: {} },
    ...openIssues(101, "elsewhere"),
  ];
  const gh = fakeGh(issues);
  assert.equal(deliver({ ...alert, repo: "o/r" }, gh.exec).action, "create");
  const paged = gh.calls.find((a) => a[0] === "api")!;
  assert.ok(paged.some((a) => a.startsWith("repos/o/r/issues?")), "the paged read asks the same repository");
  assert.deepEqual(cli(fakeGh(issues), RESOLVE), { code: 0, said: `needs-human-issue: nothing to close (marker ${markerFor(JOB)})`, writes: [] });
});

test("W1-T13404 criterion 2: a read that fails part way opens nothing, closes nothing and exits 1", () => {
  // The wanted record is on page one, so a decision on the part that arrived would act on it.
  const issues = openIssues(301, "elsewhere");
  issues[0] = { ...issues[0]!, body: `${markerFor(JOB)}\n` };
  const cut = `${JSON.stringify({ number: 301, body: `${markerFor(JOB)}\n`, title: "t", pull_request: null })}\n{"number":300,`;
  for (const failure of [{ failPage: 2 }, { failPage: 3 }, { paged: "" }, { paged: cut }]) {
    for (const args of [RAISE, RESOLVE]) {
      const result = cli(fakeGh(issues, failure), args);
      assert.equal(result.code, 1, JSON.stringify([failure, args]));
      assert.deepEqual(result.writes, []);
      assert.match(result.said, /(?:DELIVERY|RESOLVE) FAILED -- cannot read the open issue list -- /);
    }
  }
});

test("W1-T13404 criterion 2: a first read that fails is reported, and only a missing label still opens an issue", () => {
  const failing = (answer: () => string) => {
    const gh = fakeGh([]);
    return { ...gh, exec: (file: string, args: Call) => (args[1] === "list" ? answer() : gh.exec(file, args)) };
  };
  const down = () => { throw new Error("Command failed: gh issue list --label needs-human\nHTTP 502"); };
  const wrong = [down, () => '[{"number":1,', () => '{"message":"[no]"}'];
  for (const answer of wrong) {
    for (const args of [RAISE, RESOLVE]) {
      const result = cli(failing(answer), args);
      assert.equal(result.code, 1);
      assert.deepEqual(result.writes, []);
    }
  }
  const unlabelled = () => { throw new Error("could not find any label named needs-human"); };
  assert.deepEqual(cli(failing(unlabelled), RAISE).writes, ["create --title"]);
});

/** Run the shipped script against a `gh` on PATH, so the real process call answers. */
function shipped(t: TestContext, args: string[]) {
  const { dir } = ownedFixtureDir(t, "paged-lookup");
  const rows = openIssues(101, JOB).map((i) => ({ number: i.number, title: i.title, body: `${i.body}${"x".repeat(20_000)}` }));
  const shim = ghShim([
    { when: "issue list", stdout: JSON.stringify(rows.slice(0, 100)) },
    { when: "api --paginate", stdout: rows.map((row) => JSON.stringify({ ...row, pull_request: null })).join("\n") },
  ], { parent: dir });
  const env = { ...process.env, PATH: `${shim.dir}:${process.env.PATH}`, GITHUB_ACTIONS: undefined, RMD_WORKFLOW_ALERT_FILE: undefined };
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "needs-human-issue.mjs"), ...args, "--repo", "o/r"], { cwd: REPO_ROOT, env, encoding: "utf8" });
  assert.ifError(result.error);
  const sent = shim.calls().filter((call) => /^(?:issue|api) /.test(call));
  // The repository is proved on every call here; the tests then compare the rest of each command.
  for (const call of sent) assert.match(call, /^(?:issue (?:list|(?:comment|close) \d+) --repo o\/r(?: |$)|api --paginate repos\/o\/r\/issues\?)/);
  const calls = sent.map((call) => call.replace(" --repo o/r", "").replace("repos/o/r/", "repos/{owner}/{repo}/"));
  return { ...result, calls };
}

test("W1-T13404 criterion 2: the shipped command reads a list larger than one megabyte", (t) => {
  const raised = shipped(t, RAISE);
  assert.equal(raised.status, 0, raised.stderr);
  assert.ok(raised.calls[1]!.startsWith("api --paginate repos/{owner}/{repo}/issues?state=open&per_page=100&labels=needs-human --jq "));
  assert.ok(raised.calls[2]!.startsWith("issue comment 1 "));
  const closed = shipped(t, RESOLVE);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(closed.calls.at(-1), "issue close 1");
});

test("W1-T13404 criterion 3: flat suites are parsed, titled and keyed as before, and other lines still end the list", () => {
  const entries = parseNewDrift(sweepReport([FLAT, LAST]));
  assert.deepEqual(entries.map((e: object) => {
    const { source, title, body } = issueFor(e, {});
    return [source, title, body.split("\n")[0]];
  }), [
    [`clock-sweep:${FLAT}`, `clock-sweep: ${FLAT} drifts on the wall clock (fails by +7 days)`, `<!-- needs-human:clock-sweep:${FLAT} -->`],
    [`clock-sweep:${LAST}`, `clock-sweep: ${LAST} drifts on the wall clock (fails by +14 days)`, `<!-- needs-human:clock-sweep:${LAST} -->`],
  ]);
  const ended = `NEW DRIFT — 2 suite(s) NOT recorded:\n  test/${FLAT}.test.ts\nprose\n  test/${LAST}.test.ts`;
  assert.deepEqual(parseNewDrift(ended), [{ suite: FLAT, fuse: null, detail: "" }]);
});

test("W1-T13404 criterion 3: a lookup under 100 open issues makes the same single read and the same decision", () => {
  const read = ["issue", "list", "--state", "open", "--label", "needs-human", "--limit", "100", "--json", "number,body,title"];
  for (const [source, raise, recover] of [
    [JOB, ["comment 1"], ["comment 1", "close 1"]],
    ["elsewhere-too", ["create --title"], []],
  ] as const) {
    const raising = fakeGh(openIssues(99, source));
    const recovering = fakeGh(openIssues(99, source));
    assert.deepEqual(cli(raising, RAISE).writes, raise);
    assert.deepEqual(cli(recovering, RESOLVE).writes, recover);
    for (const { calls } of [raising, recovering]) {
      assert.deepEqual(calls.filter((a) => a[0] === "api" || a[1] === "list"), [read]);
    }
  }
});
