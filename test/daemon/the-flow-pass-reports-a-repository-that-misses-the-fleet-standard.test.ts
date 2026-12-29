import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";

import type { ActionsMinutesNotice } from "#src/lib/actions-minutes.js";
import { resolveProjectPreflight } from "#src/lib/ci-project-preflight.js";
import { fixedClock } from "#src/lib/clock.js";
import {
  FLEET_STANDARD_FAILED_STEP, FLEET_STANDARD_NOTICE_STEP, FLEET_STANDARD_POINTS, FLEET_STANDARD_REPORT_STEP, FLEET_STANDARD_STATE_FILE,
  FLEET_STANDARD_UNREAD_STEP, fleetStandardDue, runFleetStandardPass, SKIP_BUILD_FILE, SKIP_BUILD_SCRIPT, STANDARD_EXCEPTIONS_FILE, VERCEL_JSON,
  workflowFacts,
} from "#src/lib/fleet-standard.js";
import { FLOW_REPORT_FILE } from "#src/lib/flow-gardener.js";
import { flowGardenPass } from "#src/lib/garden-registry.js";
import { buildProjectInit } from "#src/lib/project-init.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-24T12:00:00Z");
const SHA = "a".repeat(40);
const ACTIONS = 15368;
const FLEET = 4648213;

const CODEQL = `on: {schedule: [{cron: "1 2 * * *"}]}
jobs:
  analyze:
    timeout-minutes: 10
    strategy: {matrix: {language: [javascript-typescript, actions]}}
    steps:
      - uses: github/codeql-action/init@${SHA}
        with: {languages: "\${{ matrix.language }}"}
      - uses: github/codeql-action/analyze@${SHA}
`;
const OSV = `on: {schedule: [{cron: "1 3 * * *"}]}
jobs: {scan: {uses: google/osv-scanner-action/.github/workflows/osv-scanner-reusable.yml@${SHA}}}
`;
const LIVE = `on: {schedule: [{cron: "1 * * * *"}]}
jobs: {probe: {timeout-minutes: 5, steps: [{run: scripts/live-check.sh}]}}
`;

interface FakeRepo {
  settings: Record<string, unknown>;
  protection: unknown;
  rules: unknown[];
  workflows: Record<string, string>;
  files: Record<string, string>;
}
/** A repository that meets every point. The name matches a real row of contracts/target-profiles.json. */
const good = (): FakeRepo => ({
  settings: { default_branch: "main", allow_auto_merge: true, delete_branch_on_merge: true, squash_merge_commit_message: "COMMIT_MESSAGES",
    security_and_analysis: Object.fromEntries(["secret_scanning", "secret_scanning_push_protection", "dependabot_security_updates"].map((k) => [k, { status: "enabled" }])) },
  protection: { required_status_checks: { checks: [{ context: "ci", app_id: ACTIONS }, { context: "remudero-review", app_id: FLEET }] } },
  rules: [],
  workflows: { "codeql.yml": CODEQL, "osv-scanner.yml": OSV, "live-check.yml": LIVE },
  files: { "CLAUDE.md": "rules", "plan/tasks.yaml": "[]", ".github/dependabot.yml": "updates: [{package-ecosystem: npm}, {package-ecosystem: github-actions}]",
    [SKIP_BUILD_FILE]: SKIP_BUILD_SCRIPT, "vercel.json": VERCEL_JSON },
});
const ALIASES: Record<string, string> = { dependabot: ".github/dependabot.yml", claude: "CLAUDE.md", agents: "AGENTS.md", plan: "plan/tasks.yaml",
  tasks: "plan/tasks.d", exceptions: STANDARD_EXCEPTIONS_FILE, vercel: "vercel.json", skipBuild: SKIP_BUILD_FILE };

const row = (name: string, repo: string, extra = "") => `  ${name}:\n    repo: ${repo.split("/")[1]}\n    github_repo: ${repo}\n${extra}`;
const SITE = "craigoley/remudero-site";
const APP = "craigoley/askthebot";
const SANDBOX = "craigoley/remudero-sandbox";

function world(t: FixtureScope, repos: Record<string, FakeRepo>, registry = `instances:\n${Object.keys(repos).map((r, i) => row(`i${i}`, r)).join("")}`) {
  const { dir: stateDir } = ownedFixtureDir(t, "fleet-standard");
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const notices: ActionsMinutesNotice[] = [];
  const closed: string[] = [];
  const broken = new Set<string>();
  const reads: string[] = [];
  const box = { registry: registry as string | undefined, undeliverable: false };
  const readJson = async (args: string[]): Promise<unknown> => {
    reads.push(args[1]!);
    assert.equal(args.some((a) => /^-X|--method|mutation/.test(a)), false, "the pass only reads");
    const query = args[1] === "graphql" ? args[3]! : "";
    const name = query === "" ? args[1]!.split("/").slice(1, 3).join("/") : `craigoley/${/name:"([^"]+)"/.exec(query)![1]!}`;
    if (broken.has(name)) throw new Error("HTTP 502");
    const repo = repos[name]!;
    if (query !== "") {
      return { data: { repository: { workflows: { entries: Object.entries(repo.workflows).map(([file, text]) => ({ name: file, object: { text } })) },
        ...Object.fromEntries(Object.entries(ALIASES).map(([alias, path]) => {
          assert.ok(query.includes(`${alias}:object(expression:"HEAD:${path}")`));
          return [alias, repo.files[path] === undefined ? null : { __typename: "Blob", text: repo.files[path] }];
        })) } } };
    }
    if (args[1]!.includes("/rules/branches/main")) return repo.rules;
    if (args[1]!.endsWith("/branches/main")) return { protection: repo.protection };
    return repo.settings;
  };
  const sinks = {
    registryText: () => box.registry,
    escalate: (e: ActionsMinutesNotice) => { if (box.undeliverable) return ""; notices.push(e); return `https://github.com/acme/private/issues/${notices.length}`; },
    closeIssue: (url: string, comment: string) => { closed.push(`${url.split("/").at(-1)} ${comment}`); },
  };
  const log = (step: string, extra: Record<string, unknown> = {}) => { events.push({ step, fields: extra }); };
  const ports = (atMs: number) => ({ ...sinks, stateDir, clock: fixedClock(atMs), log, readJson });
  const fields = (step: string) => events.filter((e) => e.step === step).map((e) => e.fields);
  const gaps = () => (fields(FLEET_STANDARD_REPORT_STEP).at(-1)!.repositories as Array<{ gaps: string[] }>).map((r) => r.gaps);
  return { stateDir, repos, box, broken, reads, notices, closed, sinks, log, readJson, ports, fields, gaps,
    pass: (atMs = START) => runFleetStandardPass(ports(atMs)), due: (atMs: number) => fleetStandardDue(ports(atMs), fixedClock(atMs)) };
}

test("W1-T18666 criterion 1: a repository that meets every point has no gap, and each point goes red on its own", async (t) => {
  const clean = world(t, { [SITE]: good() });
  await clean.pass();
  assert.deepEqual(clean.gaps(), [[]]);
  assert.deepEqual(clean.notices, []);

  const checks = (...list: Array<[string, number | null]>) => (r: FakeRepo) => { r.protection = { required_status_checks: { checks: list.map(([context, app_id]) => ({ context, app_id })) } }; };
  const off = (key: string) => (r: FakeRepo) => { (r.settings.security_and_analysis as Record<string, unknown>)[key] = { status: "disabled" }; };
  const breaks: Record<string, (r: FakeRepo) => void> = {
    "required-ci": checks(["remudero-review", FLEET]),
    "required-review": checks(["ci", ACTIONS]),
    "ci-source": checks(["ci", null], ["remudero-review", FLEET]),
    "review-source": checks(["ci", ACTIONS], ["remudero-review", null]),
    "auto-merge": (r) => { r.settings.allow_auto_merge = false; },
    "branch-cleanup": (r) => { r.settings.delete_branch_on_merge = false; },
    "squash-message": (r) => { r.settings.squash_merge_commit_message = "PR_BODY"; },
    "secret-scan": off("secret_scanning"),
    "push-protection": off("secret_scanning_push_protection"),
    "security-updates": off("dependabot_security_updates"),
    "code-scan": (r) => { r.workflows["codeql.yml"] = CODEQL.replace(", actions]", "]"); },
    "dependency-scan": (r) => { r.workflows["osv-scanner.yml"] = OSV.replace(/^on:.*/, "on: pull_request"); },
    "dependency-updates": (r) => { r.files[".github/dependabot.yml"] = "updates: [{package-ecosystem: npm}]"; },
    "pinned-actions": (r) => { r.workflows["ci.yml"] = "on: push\njobs: {ci: {timeout-minutes: 5, steps: [{uses: actions/checkout@v7}, {uses: ./local}]}}"; },
    "time-limits": (r) => { r.workflows["ci.yml"] = "on: push\njobs: {ci: {steps: [{run: npm test}]}}"; },
    "fork-check": (r) => { r.workflows["review.yml"] = stringify(forkWorkflow()); },
    "live-check": (r) => { delete r.workflows["live-check.yml"]; },
    "build-skip": (r) => { delete r.files[SKIP_BUILD_FILE]; },
    "agent-rules": (r) => { delete r.files["CLAUDE.md"]; },
    plan: (r) => { delete r.files["plan/tasks.yaml"]; },
    "exceptions-file": (r) => { r.files[STANDARD_EXCEPTIONS_FILE] = "exceptions: {no-such-point: because}"; },
  };
  for (const [point, change] of Object.entries(breaks)) {
    const h = world(t, { [SITE]: good() });
    change(h.repos[SITE]!);
    await h.pass();
    assert.deepEqual(h.gaps(), [[point]], point);
  }
  const unlisted = world(t, { "craigoley/new-game": good() });
  await unlisted.pass();
  assert.deepEqual(unlisted.gaps(), [["test-folders"]], "core has no row for it");
  assert.deepEqual(FLEET_STANDARD_POINTS.map((p) => p.id).filter((id) => breaks[id] === undefined), ["test-folders"], "every point has a case here");
});

test("W1-T19489 criterion 1: a declared-empty repository passes the test-folders point", async (t) => {
  const h = world(t, { [SANDBOX]: good() });
  await h.pass();
  assert.deepEqual(h.gaps(), [[]]);
});

test("W1-T19489 criterion 2: project init does not list test-folders as remaining for a declared-empty target", () => {
  const [owner, repo] = SANDBOX.split("/") as [string, string];
  const { remaining } = buildProjectInit({
    owner, repo, profile: "ts-node",
    baselines: { coveragePct: 73.4, branchesPct: 68.9, mutationScorePct: 61.2, dupPct: 4.2 },
  });
  assert.equal(remaining.some(({ point }) => point === "test-folders"), false);
});

test("W1-T19489 criterion 3: an unlisted repository still reports the test-folders gap", async (t) => {
  const h = world(t, { "craigoley/new-game": good() });
  await h.pass();
  assert.deepEqual(h.gaps(), [["test-folders"]]);
});

test("W1-T19489 criterion 4: a registered target still passes the test-folders point", async (t) => {
  const h = world(t, { [APP]: good() });
  await h.pass();
  assert.deepEqual(h.gaps(), [[]]);
});

test("W1-T19489 criterion 5: a declared-empty target preflight still has no commands", (t) => {
  const checkout = gitRepo({ kind: "sandbox-preflight", scope: t });
  checkout.addRemote("origin", `https://github.com/${SANDBOX}.git`);
  const profile = resolveProjectPreflight(checkout.dir);
  if (profile.kind !== "consumer") assert.fail(JSON.stringify(profile));
  assert.equal(profile.repository, SANDBOX);
  assert.deepEqual(profile.commands, []);
});

const forkJob = () => ({
  "timeout-minutes": 5,
  if: "github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository",
  permissions: { contents: "write" },
  steps: [{ uses: `actions/checkout@${SHA}`, with: { ref: "${{ inputs.pr }}" } }],
});
const forkWorkflow = () => ({ on: {
  workflow_dispatch: { inputs: { pr: { type: "string", required: true } } },
  workflow_run: { workflows: ["ci"], types: ["completed"] },
}, jobs: { review: forkJob() } });

test("fork-check criterion 1: a job that can run code from a fork is a gap until a step refuses forks", async (t) => {
  const h = world(t, { [SITE]: good() });
  const doc = forkWorkflow();
  const jobs: Record<string, unknown> = {
    review: doc.jobs.review,
    build: { ...forkJob(), permissions: undefined, env: { TOKEN: "${{ secrets.REVIEW_TOKEN }}" },
      if: "github.event_name == 'workflow_run' || github.event.pull_request.head.repo.full_name == github.repository",
      steps: [{ uses: `actions/checkout@${SHA}`, with: { ref: "${{ github.event.workflow_run.head_sha }}" } }] },
    deploy: { ...forkJob(), permissions: "write-all", env: { PR: "${{ inputs.pr }}" }, steps: [{ run: "gh pr checkout \"$PR\"" }] },
  };
  const text = () => stringify({ ...doc, jobs });
  assert.deepEqual(workflowFacts("review.yml", text()).forkUnsafeJobs, ["review", "build", "deploy"]);
  h.repos[SITE]!.workflows["review.yml"] = text();
  await h.pass();
  assert.deepEqual(h.gaps(), [["fork-check"]]);
  assert.match(h.notices[0]!.detail, /fork-check: .*review in review.yml.*build in review.yml.*deploy in review.yml/);
  assert.equal(h.reads.length, 4, "the existing workflow-text read supplies every input");

  for (const marker of ["head.repo.full_name", "isCrossRepository", "headRepository"]) {
    for (const job of Object.values(jobs)) {
      const steps = (job as { steps: unknown[] }).steps;
      steps.unshift({ run: `echo '\${{ github.event.pull_request.${marker} }}'` });
    }
    assert.deepEqual(workflowFacts("review.yml", text()).forkUnsafeJobs, [], marker);
    for (const job of Object.values(jobs)) (job as { steps: unknown[] }).steps.shift();
  }
  jobs.review = { ...forkJob(), steps: [{ if: "!github.event.pull_request.isCrossRepository", run: "gh pr checkout 1" }] };
  assert.deepEqual(workflowFacts("review.yml", text()).forkUnsafeJobs, ["build", "deploy"], "a step check protects only its own job");
  jobs.build = { ...forkJob(), steps: [{ run: "echo '${{ github.event.pull_request.head.repo.full_name }}'" }] };
  jobs.deploy = { ...forkJob(), steps: [{ run: "echo '${{ github.event.pull_request.headRepository }}'" }] };
  h.repos[SITE]!.workflows["review.yml"] = text();
  await h.pass(START + 24 * HOUR);
  assert.deepEqual(h.gaps(), [[]]);
  assert.equal(h.closed.length, 1);

  for (const on of ["workflow_dispatch", ["pull_request", "repository_dispatch"], { workflow_run: {} }, { schedule: [{ cron: "1 2 * * *" }] }, { pull_request_target: {} }]) {
    for (const access of [{ permissions: "write-all" }, { env: { TOKEN: "${{ secrets['REVIEW_TOKEN'] }}" } },
      { env: { TOKEN: '${{ secrets["REVIEW_TOKEN"] }}' } }]) {
      const job = { ...forkJob(), permissions: undefined, ...access };
      assert.deepEqual(workflowFacts("a.yml", stringify({ on, permissions: { contents: "read" }, jobs: { review: job } })).forkUnsafeJobs, ["review"]);
    }
    const job = { ...forkJob(), permissions: undefined };
    assert.deepEqual(workflowFacts("a.yml", stringify({ on, permissions: { contents: "write" }, jobs: { review: job } })).forkUnsafeJobs, ["review"]);
  }
});

test("fork-check criterion 2: invariant:no-false-gap, a job that lacks one part of the risk is never a gap", async (t) => {
  const h = world(t, { [SITE]: good() });
  const safe: Array<[string, unknown]> = [
    ...["pull_request", ["pull_request"], { pull_request: {} }, "push", { issue_comment: {} }].map((on): [string, unknown] => [stringify(on), { ...forkWorkflow(), on }]),
    ...[undefined, {}, "read-all", { contents: "read" }].map((permissions): [string, unknown] => [String(permissions),
      { ...forkWorkflow(), jobs: { review: { ...forkJob(), permissions, env: { TOKEN: "${{ secrets.GITHUB_TOKEN }}" } } } }]),
    ["job overrides workflow write", { ...forkWorkflow(), permissions: "write-all", jobs: { review: { ...forkJob(), permissions: {} } } }],
    ["bracket token is not another secret", { ...forkWorkflow(), jobs: { review: { ...forkJob(), permissions: "read-all", env: { TOKEN: "${{ secrets['GITHUB_TOKEN'] }}" } } } }],
    ...[undefined, "main", "${{ github.sha }}", "${{ github.ref }}", "${{ github.event.pull_request.base.sha }}", "${{ github.base_ref }}"]
      .map((ref): [string, unknown] => [String(ref), { ...forkWorkflow(), jobs: { review: { ...forkJob(), steps: [{ uses: `actions/checkout@${SHA}`, with: { ref } }] } } }]),
    ["another action's ref", { ...forkWorkflow(), jobs: { review: { ...forkJob(), steps: [{ uses: `acme/action@${SHA}`, with: { ref: "${{ inputs.pr }}" } }] } } }],
    ["ordinary command", { ...forkWorkflow(), jobs: { review: { ...forkJob(), steps: [{ run: "npm test" }] } } }],
    ["risk parts in different jobs", { ...forkWorkflow(), jobs: { reader: { ...forkJob(), permissions: "read-all" }, writer: { ...forkJob(), steps: [] } } }],
  ];
  for (const [label, doc] of safe) {
    const text = stringify(doc);
    assert.deepEqual(workflowFacts("review.yml", text).forkUnsafeJobs, [], label);
    h.repos[SITE]!.workflows["review.yml"] = text;
    await h.pass();
    assert.deepEqual(h.gaps(), [[]], label);
  }
  assert.deepEqual(h.notices, []);
});

test("W1-T18999 criterion 1: a repository with a live site needs core's skip script and a vercel.json that runs it", async (t) => {
  const missing = async (change: (files: Record<string, string>, repo: FakeRepo) => void) => {
    const h = world(t, { [SITE]: good() });
    change(h.repos[SITE]!.files, h.repos[SITE]!);
    await h.pass();
    return h.gaps()[0]!;
  };
  assert.deepEqual(await missing((files) => { files[SKIP_BUILD_FILE] += "exit 0\n"; }), ["build-skip"], "a changed copy");
  assert.deepEqual(await missing((files) => { delete files["vercel.json"]; }), ["build-skip"], "nothing runs the script");
  assert.deepEqual(await missing((files) => { files["vercel.json"] = '{"ignoreCommand": "exit 1"}'; }), ["build-skip"], "another command");
  assert.deepEqual(await missing((files) => { files["vercel.json"] = "{"; }), ["build-skip"], "a file Vercel cannot read either");
  assert.deepEqual(await missing((files) => { files["vercel.json"] = JSON.stringify({ framework: "nextjs", ...JSON.parse(VERCEL_JSON) }); }), [], "other settings may stand beside it");
  assert.deepEqual(await missing((files, repo) => { delete files[SKIP_BUILD_FILE]; delete files["vercel.json"]; delete repo.workflows["live-check.yml"]; }),
    ["live-check"], "a repository without a live site builds nothing on Vercel");
});

test("W1-T18666 criterion 1: the other forms of a met or missed point are read the same way", async (t) => {
  const rules = world(t, { [SITE]: good() });
  rules.repos[SITE]!.protection = { enabled: false, required_status_checks: { checks: [] } };
  rules.repos[SITE]!.rules = [{ type: "deletion" }, { type: "required_status_checks", parameters: { required_status_checks: [
    { context: "ci", integration_id: ACTIONS }, { context: "remudero-review", integration_id: FLEET }] } }];
  rules.repos[SITE]!.workflows["osv-scanner.yml"] = "on: {schedule: [{cron: 1 2 * * *}]}\njobs: {scan: {timeout-minutes: 5, steps: [{run: ./osv-scanner --recursive .}]}}";
  await rules.pass();
  assert.deepEqual(rules.gaps(), [[]], "a ruleset and a downloaded scanner count too");

  // Names alone still show what is required. Their source stays unknown, unless a ruleset names it.
  const names = world(t, { [SITE]: good() });
  names.repos[SITE]!.protection = { required_status_checks: { contexts: ["ci", "remudero-review"] } };
  await names.pass();
  assert.deepEqual(names.gaps(), [[]]);
  const unknown = () => (names.fields(FLEET_STANDARD_REPORT_STEP).at(-1)!.repositories as Array<{ unknown: string[] }>)[0]!.unknown;
  assert.deepEqual(unknown(), ["ci-source", "review-source"]);
  names.repos[SITE]!.rules = rules.repos[SITE]!.rules;
  await names.pass(START + 24 * HOUR);
  assert.deepEqual([names.gaps(), unknown()], [[[]], []]);
  names.repos[SITE]!.rules = [];
  names.repos[SITE]!.protection = { required_status_checks: { contexts: ["ci"], checks: [{ context: "ci", app_id: null }] } };
  await names.pass(START + 48 * HOUR);
  assert.deepEqual(names.gaps(), [["required-review", "ci-source"]], "a check that any app may report is a gap, listed twice or not");

  const h = world(t, { [SITE]: good(), [APP]: good() });
  delete h.repos[SITE]!.workflows["codeql.yml"];
  h.repos[APP]!.workflows["codeql.yml"] = CODEQL.replace(/^on:.*/, "on: pull_request");
  await h.pass();
  assert.deepEqual(h.gaps(), [["code-scan"], ["code-scan"]]);
  assert.match(h.notices[0]!.detail, /remudero-site:\n- code-scan: no CodeQL scan\n[^]*askthebot:\n- code-scan: CodeQL does not scan the default branch on a schedule/);
  assert.deepEqual(workflowFacts("a.yml", "on: push\njobs: {a: {uses: o/r/x.yml@v1}, b: {steps: []}}").untimedJobs, ["b"], "a reusable call takes no limit");
});

test("W1-T18692 criterion 1: a container image needs a version or a digest, and an image that no job runs in does not count", async (t) => {
  const h = world(t, { [SITE]: good() });
  const gap = async (container: string) => {
    h.repos[SITE]!.workflows["scan.yml"] = `on: push\njobs: {scan: {timeout-minutes: 5, ${container}, steps: [{run: x}]}}`;
    await h.pass();
    return h.gaps()[0];
  };
  for (const image of ["tool/tool", "tool/tool:latest", "host.example:5000/tool"]) {
    assert.deepEqual(await gap(`container: "${image}"`), ["pinned-actions"], image);
    assert.deepEqual(await gap(`services: {db: {image: "${image}"}}`), ["pinned-actions"], `a service in ${image}`);
  }
  assert.match(h.notices.at(-1)!.detail, /pinned-actions: .*tool\/tool in scan\.yml/);
  for (const image of ["tool/tool:1.2", `tool/tool@sha256:${"b".repeat(64)}`, "host.example:5000/tool:v1.61.0-noble"]) assert.deepEqual(await gap(`container: {image: "${image}"}`), [], image);
  h.repos[SITE]!.workflows["scan.yml"] = `on: push\njobs: {scan: {timeout-minutes: 5, steps: [{uses: "o/r@${SHA}", with: {image: tool/tool}}]}}`;
  await h.pass();
  assert.deepEqual(h.gaps(), [[]]);
});

test("W1-T18666 criterion 2: every live registry row is read, a new row at once, and a retired one never", async (t) => {
  const h = world(t, { [SITE]: good(), [APP]: good() }, `instances:\n${row("site", SITE)}`);
  assert.equal(h.due(START), true);
  await h.pass();
  assert.equal(h.gaps().length, 1);
  assert.equal(h.due(START + 23 * HOUR), false);
  assert.equal(h.due(START + 24 * HOUR), true);

  // The new repository is in shadow, so its review is not required yet.
  h.repos[APP]!.protection = { required_status_checks: { checks: [{ context: "ci", app_id: ACTIONS }] } };
  h.box.registry = `instances:\n${row("site", SITE, "    retired: true\n")}${row("app", APP, "    mode: shadow\n")}`;
  assert.equal(h.due(START + HOUR), true, "a changed registry does not wait for tomorrow");
  await h.pass(START + HOUR);
  assert.deepEqual((h.fields(FLEET_STANDARD_REPORT_STEP).at(-1)!.repositories as Array<{ repository: string; gaps: string[] }>).map((r) => [r.repository, r.gaps]), [[APP, []]]);
  h.box.registry = `instances:\n${row("app", APP, "    mode: live\n")}`;
  await h.pass(START + 2 * HOUR);
  assert.deepEqual(h.gaps(), [["required-review"]]);

  h.box.registry = undefined;
  assert.equal(h.due(START + 90 * HOUR), false, "a checkout without a registry manages nothing");
  const before = h.reads.length;
  await h.pass(START + 90 * HOUR);
  assert.equal(h.reads.length, before);
});

test("W1-T18666 criterion 3: a written exception is never a gap, and one without a reason does not count", async (t) => {
  const h = world(t, { [SITE]: good(), [APP]: good() });
  for (const r of Object.values(h.repos)) delete r.workflows["live-check.yml"];
  h.repos[SITE]!.files[STANDARD_EXCEPTIONS_FILE] = "exceptions:\n  live-check: There is no live site.\n";
  h.repos[APP]!.files[STANDARD_EXCEPTIONS_FILE] = "exceptions:\n  live-check: \"\"\n";
  await h.pass();
  assert.deepEqual(h.gaps(), [[], ["live-check", "exceptions-file"]]);
  assert.deepEqual((h.fields(FLEET_STANDARD_REPORT_STEP)[0]!.repositories as Array<{ exceptions: string[] }>)[0]!.exceptions, ["live-check"]);
  h.repos[SITE]!.files[STANDARD_EXCEPTIONS_FILE] = "exceptions: [";
  await h.pass(START + 24 * HOUR);
  assert.deepEqual(h.gaps()[0], ["live-check", "exceptions-file"]);
});

test("W1-T18666 criterion 4: invariant:unknown-is-never-a-gap, what GitHub does not show neither opens nor closes one", async (t) => {
  const h = world(t, { [SITE]: good(), [APP]: good() });
  delete h.repos[SITE]!.settings.security_and_analysis;
  h.repos[SITE]!.protection = undefined;
  await h.pass();
  const [site] = h.fields(FLEET_STANDARD_REPORT_STEP)[0]!.repositories as Array<{ gaps: string[]; unknown: string[] }>;
  assert.deepEqual(site!.gaps, []);
  assert.deepEqual(site!.unknown, ["required-ci", "required-review", "ci-source", "review-source", "secret-scan", "push-protection", "security-updates"]);
  assert.deepEqual(h.notices, []);

  // A known gap stays while the setting is hidden, and while the whole repository cannot be read.
  h.repos[SITE]!.settings.security_and_analysis = { secret_scanning: { status: "disabled" } };
  await h.pass(START + 24 * HOUR);
  assert.equal(h.notices.length, 1);
  delete h.repos[SITE]!.settings.security_and_analysis;
  await h.pass(START + 48 * HOUR);
  h.broken.add(SITE);
  await h.pass(START + 72 * HOUR);
  assert.deepEqual(h.closed, []);
  assert.equal(h.notices.length, 1);
  assert.deepEqual(h.fields(FLEET_STANDARD_UNREAD_STEP), [{ repository: SITE, error: "HTTP 502" }]);
  assert.deepEqual(h.fields(FLEET_STANDARD_REPORT_STEP).at(-1)!.unread_repositories, [SITE]);
  assert.equal(h.gaps().length, 1, "the other repository is still read");
  assert.equal(h.due(START + 73 * HOUR), true, "an unread repository is tried again within the hour");

  for (const answer of [{}, { default_branch: "main" }]) {
    const odd = world(t, { [SITE]: good() });
    odd.repos[SITE]!.settings = answer;
    if ("default_branch" in answer) odd.repos[SITE]!.rules = {} as unknown[];
    await odd.pass();
    assert.equal(odd.fields(FLEET_STANDARD_UNREAD_STEP).length, 1);
  }
  const noFiles = world(t, { [SITE]: good() });
  await runFleetStandardPass({ ...noFiles.ports(START), readJson: async (args) => args[1] === "graphql" ? { data: { repository: null } } : noFiles.readJson(args) });
  assert.match(String(noFiles.fields(FLEET_STANDARD_UNREAD_STEP)[0]!.error), /no files/);
});

test("W1-T18666 criterion 5: one notice lists every gap, a new gap replaces it, and it closes when none is left", async (t) => {
  const h = world(t, { [SITE]: good(), [APP]: good() });
  h.repos[SITE]!.settings.allow_auto_merge = false;
  h.repos[APP]!.settings.delete_branch_on_merge = false;
  await h.pass();
  assert.equal(h.notices[0]!.summary, "2 gaps between the managed repositories and the fleet standard");
  const listed = (i: number) => h.notices[i]!.detail.split("\n").filter((l) => /:$|^- /.test(l));
  assert.deepEqual(listed(0), [`${SITE}:`, "- auto-merge: auto-merge is off", `${APP}:`, "- branch-cleanup: a merged branch is not deleted"]);
  await h.pass(START + 24 * HOUR);
  h.repos[APP]!.settings.delete_branch_on_merge = true;
  await h.pass(START + 48 * HOUR);
  assert.equal(h.notices.length, 1, "the same gaps, or fewer, raise nothing");
  assert.deepEqual(h.closed, []);

  h.repos[APP]!.settings.squash_merge_commit_message = "PR_BODY";
  await h.pass(START + 72 * HOUR);
  assert.equal(h.notices.length, 2);
  assert.deepEqual(h.closed, ["1 A new gap appeared. A newer notice lists all of them."]);
  assert.deepEqual(listed(1), [`${SITE}:`, "- auto-merge: auto-merge is off", `${APP}:`, "- squash-message: a squash merge does not keep the commit messages"], "the old gap is listed again beside the new one");
  Object.assign(h.repos, { [SITE]: good(), [APP]: good() });
  await h.pass(START + 96 * HOUR);
  assert.deepEqual(h.closed.slice(1), ["2 Every managed repository meets the standard again."]);
  assert.deepEqual(h.fields(FLEET_STANDARD_NOTICE_STEP).map((f) => f.outcome), ["raised", "closed", "raised", "closed"]);
  assert.equal(h.fields(FLEET_STANDARD_REPORT_STEP).at(-1)!.outcome, "met");

  // A notice that could not be raised is not taken for a raised one: the same gap is told within the hour.
  const late = world(t, { [SITE]: good() });
  late.repos[SITE]!.settings.allow_auto_merge = false;
  late.box.undeliverable = true;
  await late.pass();
  assert.deepEqual(late.fields(FLEET_STANDARD_NOTICE_STEP).map((f) => f.outcome), ["undelivered"]);
  assert.equal(late.due(START + HOUR), true);
  late.box.undeliverable = false;
  await late.pass(START + HOUR);
  assert.equal(late.notices.length, 1);
  assert.equal(late.due(START + 2 * HOUR), false);
});

test("W1-T18666 criterion 6: the self flow pass runs the check, a managed pass never does, and a failure holds nothing else", async (t) => {
  const h = world(t, { [SITE]: good() });
  h.repos[SITE]!.settings.allow_auto_merge = false;
  const deps = { stateDir: h.stateDir, repoRoot: h.stateDir, clock: fixedClock(START), log: h.log,
    openWorkspace: () => { throw new Error("nothing is filed here"); } } as unknown as Parameters<typeof flowGardenPass>[0];
  const mint = () => { throw new Error("nothing is minted here"); };
  const run = (io: Parameters<typeof flowGardenPass>[4]) => flowGardenPass(deps, "craigoley", "remudero", mint, io);

  await run({ shadow: true, readJson: h.readJson, standard: h.sinks })();
  assert.deepEqual(h.fields(FLEET_STANDARD_REPORT_STEP), []);
  const pass = run({ readJson: h.readJson, standard: h.sinks });
  assert.equal(await pass.due(), true);
  await pass();
  assert.equal(h.notices.length, 1);
  assert.ok(readFileSync(join(h.stateDir, FLOW_REPORT_FILE), "utf8").length > 0);
  assert.equal(await pass.due(), false);

  h.box.registry = "instances:\n  bad:\n    project: x\n";
  await pass();
  assert.equal(h.fields(FLEET_STANDARD_FAILED_STEP)[0]!.stage, "pass");
  assert.equal(await pass.due(), false, "a pass that threw waits its hour");

  writeFileSync(join(h.stateDir, FLEET_STANDARD_STATE_FILE), "{");
  h.box.registry = `instances:\n${row("site", SITE)}`;
  assert.equal(await pass.due(), true);
  await pass();
  assert.equal(h.fields(FLEET_STANDARD_FAILED_STEP)[1]!.stage, "state");
  assert.equal(h.fields(FLEET_STANDARD_REPORT_STEP).length, 2);
});

test("W1-T18666 criterion 7: the written standard names exactly the points that core checks", () => {
  const page = readFileSync(join(REPO_ROOT, "docs/fleet-standard.md"), "utf8");
  assert.deepEqual([...page.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]), FLEET_STANDARD_POINTS.map((p) => p.id));
});
