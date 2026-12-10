/**
 * W1-T15500 — EVERY FLEET ESCALATION WRITER FILES TO PRIVATE OPS; NONE OPENS A PUBLIC CORE ISSUE.
 *
 * invariant:no-public-escalation — no escalation issue is created on the code repository. With no private escalation
 * repository an issue gateway is the unfiled one (a ledger row, never an issue), whichever of the three constructors
 * built it and whichever repository the code repository is; a named route files exactly where it names.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ESCALATION_REPOSITORY_ENV, escalate, escalationDestinationAt, ghIssueGateway, ghIssueGatewayAsync, ghIssueGatewayGraphql,
  issueGatewayRepository, issueGatewayUnfiled, NEEDS_HUMAN_LABEL, type AsyncIssueGateway, type Escalation,
  type EscalationDestinationRead,
} from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const CODE = { owner: "craigoley", repo: "remudero" };
const CODE_REPO = `${CODE.owner}/${CODE.repo}`;
const OPS = "craigoley/remudero-ops";
const NO_ROUTE = "no-private-escalation-repository";
const named: EscalationDestinationRead = () => ({ outcome: "named", repository: OPS });
const unrouted: EscalationDestinationRead = () => ({ outcome: "unfiled", reason: NO_ROUTE, unrouted: true });
const unreadable: EscalationDestinationRead = () => ({ outcome: "unfiled", reason: "private-escalation-repository-unreadable: x" });

const escalation = (): Escalation => ({
  class: "MANUAL", taskId: "W1-T15500", summary: "PR https://github.com/craigoley/remudero/pull/1 needs a decision",
  detail: "A fleet escalation naming a public PR.",
  options: [{ label: "re-review", detail: "re-run the review" }, { label: "hand-review", detail: "review by hand" }],
  recommendation: "re-review",
});

/** Every `gh` argv a gateway ran, answering each form's read and write as GitHub would. */
function recorder() {
  const calls: string[][] = [];
  const answer = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "create") return `https://github.com/${args[args.indexOf("--repo") + 1]}/issues/7\n`;
    if (args[0] === "api" && args[1] === "graphql") {
      const query = args.find((arg) => arg.startsWith("query="))!;
      const repository = args.find((arg) => arg.startsWith("repositoryId="))?.slice("repositoryId=".length)
        ?? `${args.find((arg) => arg.startsWith("owner="))?.slice(6)}/${args.find((arg) => arg.startsWith("name="))?.slice(5)}`;
      if (query.startsWith("query=mutation")) return JSON.stringify({ data: { createIssue: { issue: { url: `https://github.com/${repository}/issues/8` } } } });
      if (query.includes("issues(labels:")) return JSON.stringify({ data: { repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } });
      const labels = args.flatMap((arg) => /^l\d+=/.test(arg) ? [[arg.slice(0, arg.indexOf("=")), { id: arg.slice(arg.indexOf("=") + 1) }]] : []);
      return JSON.stringify({ data: { repository: { id: repository, ...Object.fromEntries(labels) } } });
    }
    return "[]";
  };
  return { calls, sync: answer, async: async (args: string[]) => answer(args) };
}

type Form = { name: string; build: (route: EscalationDestinationRead, gh: ReturnType<typeof recorder>, repo?: string) => AsyncIssueGateway };
const FORMS: Form[] = [
  { name: "ghIssueGateway", build: (destination, gh, repo = CODE.repo) => ghIssueGateway(CODE.owner, repo, { exec: gh.sync, destination }) as unknown as AsyncIssueGateway },
  { name: "ghIssueGatewayAsync", build: (destination, gh, repo = CODE.repo) => ghIssueGatewayAsync(CODE.owner, repo, { exec: gh.async, destination }) },
  { name: "ghIssueGatewayGraphql", build: (destination, gh, repo = CODE.repo) => ghIssueGatewayGraphql(CODE.owner, repo, { exec: gh.async, destination }) },
];

/** Drives every write and read a gateway has, tolerating a refusal: only what reached `gh` is judged. */
async function drive(gateway: AsyncIssueGateway): Promise<void> {
  const attempts: Array<() => unknown> = [
    () => gateway.create("title", "body", [NEEDS_HUMAN_LABEL]),
    () => gateway.comment?.(`https://github.com/${CODE_REPO}/issues/1`, "comment"),
    () => gateway.closeWithComment?.(`https://github.com/${CODE_REPO}/issues/1`, "closing"),
    () => gateway.editBody?.(`https://github.com/${CODE_REPO}/issues/1`, "body"),
    () => gateway.ensureLabel?.(NEEDS_HUMAN_LABEL),
    () => gateway.listOpen?.(NEEDS_HUMAN_LABEL),
  ];
  for (const attempt of attempts) {
    try { await attempt(); } catch { /* an unfiled gateway refuses by design; a named one may reject a bare fake */ }
  }
}

const namesTarget = (calls: string[][], repo: string) => calls.filter((args) => args.some((arg) => arg.toLowerCase().includes(repo)));
const namesCode = (calls: string[][]) => namesTarget(calls, CODE_REPO);

function ledger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15500-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.ndjson");
  return { path, rows: () => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) };
}

test("W1-T15500 criterion 1: with no private escalation repository no gateway opens an issue on the code repository", async (t) => {
  const { path, rows } = ledger(t);
  for (const form of FORMS) for (const repo of [CODE.repo, "managed-site"]) {
    const gh = recorder();
    const gateway = form.build(unrouted, gh, repo);
    assert.equal(issueGatewayUnfiled(gateway), NO_ROUTE, `${form.name} on ${repo}: the unrouted route is the unfiled gateway`);
    assert.equal(issueGatewayRepository(gateway), undefined, `${form.name}: it files in no repository`);
    await assert.rejects(async () => gateway.create("title", "body", [NEEDS_HUMAN_LABEL]),
      /no escalation issue is filed: no-private-escalation-repository/, `${form.name}: create is refused with its reason`);
    await drive(gateway);
    assert.deepEqual(gh.calls, [], `${form.name}: no gh issue create, no createIssue, no read of the code repository`);
  }
  // An escalation through the sync gateway is recorded unfiled with the reason, and nothing reached gh.
  const gh = recorder();
  const issues = ghIssueGateway(CODE.owner, CODE.repo, { exec: gh.sync, destination: unrouted });
  assert.equal(withLiveWritesAllowed(() => escalate(escalation(), { issues, ledgerPath: path, runId: "RUN-1" })), "");
  const unfiled = rows().filter((row) => row.step === "escalation.not_filed");
  assert.deepEqual(unfiled.map((row) => [row.task_id, row.reason]), [["W1-T15500", NO_ROUTE]]);
  assert.equal(rows().some((row) => row.step === "escalation.issue_opened"), false);
  assert.deepEqual(gh.calls, []);
  // The real default: the host's own route with no environment route and no plan destination.
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15500-state-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const before = process.env[ESCALATION_REPOSITORY_ENV];
  delete process.env[ESCALATION_REPOSITORY_ENV];
  t.after(() => { if (before === undefined) delete process.env[ESCALATION_REPOSITORY_ENV]; else process.env[ESCALATION_REPOSITORY_ENV] = before; });
  for (const repo of [CODE.repo, "some-managed-site"]) {
    const real = recorder();
    const gateway = ghIssueGateway(CODE.owner, repo, { exec: real.sync, destination: escalationDestinationAt(stateDir) });
    assert.equal(issueGatewayUnfiled(gateway), NO_ROUTE, `${repo}: no plan destination, no route`);
    await drive(gateway as unknown as AsyncIssueGateway);
    assert.deepEqual(real.calls, []);
  }
});

test("W1-T15500 criterion 2: a named private route files exactly where it names, through the GraphQL and the gh CLI gateway", async (t) => {
  for (const form of FORMS) {
    const gh = recorder();
    const gateway = form.build(named, gh);
    assert.equal(issueGatewayUnfiled(gateway), undefined, `${form.name}: a named route is not unfiled`);
    assert.equal(issueGatewayRepository(gateway), OPS, `${form.name}: it files in the named repository`);
    const url = await withLiveWritesAllowed(async () => gateway.create("title", "body", [NEEDS_HUMAN_LABEL]));
    assert.equal(url, form.name === "ghIssueGatewayGraphql" ? `https://github.com/${OPS}/issues/8` : `https://github.com/${OPS}/issues/7`,
      `${form.name}: the issue is opened in ${OPS}`);
    assert.ok(gh.calls.length > 0, `${form.name}: the create reached gh`);
    assert.deepEqual(namesCode(gh.calls.map((args) => args.filter((arg) => !arg.startsWith("body="))
      .filter((arg) => !arg.startsWith("**")))).filter((args) => !args.some((arg) => arg.includes(OPS))), [],
    `${form.name}: no call names the code repository as its target`);
  }
  // The operator's explicit route (the environment) names the same repository and is read ahead of the plan destination.
  const before = process.env[ESCALATION_REPOSITORY_ENV];
  process.env[ESCALATION_REPOSITORY_ENV] = OPS;
  t.after(() => { if (before === undefined) delete process.env[ESCALATION_REPOSITORY_ENV]; else process.env[ESCALATION_REPOSITORY_ENV] = before; });
  const gh = recorder();
  const viaEnv = ghIssueGateway(CODE.owner, CODE.repo, { exec: gh.sync, destination: escalationDestinationAt(undefined) });
  assert.equal(issueGatewayRepository(viaEnv), OPS);
  const created = await withLiveWritesAllowed(async () => viaEnv.create("title", "body", [NEEDS_HUMAN_LABEL]));
  assert.equal(created, `https://github.com/${OPS}/issues/7`);
  const create = gh.calls.find((args) => args[0] === "issue" && args[1] === "create")!;
  assert.equal(create[create.indexOf("--repo") + 1], OPS);
});

test("W1-T15500 criterion 3: invariant no-public-escalation, no gateway path passes the code repository to issue create", async () => {
  const routes: Array<[string, EscalationDestinationRead]> = [["unrouted", unrouted], ["unreadable", unreadable], ["named", named]];
  for (const form of FORMS) {
    for (const [label, route] of routes) for (const repo of [CODE.repo, "managed-site"]) {
      const codeRepo = `${CODE.owner}/${repo}`;
      const gh = recorder();
      const gateway = form.build(route, gh, repo);
      await withLiveWritesAllowed(() => drive(gateway));
      const creates = gh.calls.filter((args) => (args[0] === "issue" && args[1] === "create")
        || args.some((arg) => arg.startsWith("query=mutation") && arg.includes("createIssue")));
      for (const args of creates) {
        const target = args[0] === "issue" ? args[args.indexOf("--repo") + 1]
          : args.find((arg) => arg.startsWith("repositoryId="))!.slice("repositoryId=".length);
        assert.notEqual(target?.toLowerCase(), codeRepo, `${form.name} on the ${label} route created an issue on ${codeRepo}`);
      }
      assert.equal(creates.length, label === "named" ? 1 : 0, `${form.name} on the ${label} route for ${codeRepo}: creates`);
      if (label !== "named") assert.deepEqual(namesTarget(gh.calls, codeRepo), [], `${form.name} on the ${label} route reaches nothing on ${codeRepo}`);
    }
  }
});
