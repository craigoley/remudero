/**
 * W1-T15500 — NO ESCALATION WRITER FILES ON THE CODE REPOSITORY.
 *
 * INVARIANT no-public-escalation: with no private escalation repository every issue gateway files nowhere. Each
 * gateway below is driven over a `gh` stand-in that would accept a create on any repository, so a fallback to the
 * code repository shows up as a recorded call.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as escalateModule from "#src/lib/escalate.js";
import {
  ESCALATION_REPOSITORY_ENV, escalate, escalateAsync, escalationDestinationAt, ghIssueGateway, ghIssueGatewayAsync,
  ghIssueGatewayGraphql, issueGatewayUnfiled, NEEDS_HUMAN_LABEL, type AsyncIssueGateway, type Escalation,
  type EscalationDestinationRead,
} from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NO_ROUTE = "no-private-escalation-repository";
const OPS = "acme/private-ops";
/** A managed repository and the engine's own: neither may receive an issue when unrouted. */
const CODE_REPOSITORIES = ["acme/public-product", "craigoley/remudero"] as const;

function escalation(taskId: string): Escalation {
  return {
    class: "MANUAL", taskId, summary: "a proof runner cannot load test files", detail: "no PR is named",
    options: [{ label: "re-run", detail: "run the review again" }], recommendation: "re-run",
  };
}

/** A `gh` stand-in that serves every write and read of both transports, for any repository. */
function acceptingGh() {
  const calls: string[][] = [];
  const field = (args: string[], name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const creates: string[] = [];
  let graphqlRepository = "";
  const exec = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "create") {
      const repository = args[args.indexOf("--repo") + 1]!;
      creates.push(repository);
      return `https://github.com/${repository}/issues/1\n`;
    }
    if (args[1] === "graphql") {
      const query = field(args, "query")!;
      if (query.startsWith("mutation")) {
        creates.push(graphqlRepository);
        return JSON.stringify({ data: { createIssue: { issue: { url: `https://github.com/${graphqlRepository}/issues/1` } } } });
      }
      graphqlRepository = `${field(args, "owner")}/${field(args, "name")}`;
      if (query.includes("issues(")) return JSON.stringify({ data: { repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } });
      const ids = Object.fromEntries([...query.matchAll(/\b(l\d+):label/g)].map((m) => [m[1]!, { id: `id-${m[1]}` }]));
      return JSON.stringify({ data: { repository: { id: "repository-id", ...ids } } });
    }
    if (args[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(args[1] ?? "")) return "true\n";
    if (args[0] === "api") return "[]";
    return "";
  };
  return { calls, creates, exec, execAsync: async (args: string[]) => exec(args) };
}

type Gh = ReturnType<typeof acceptingGh>;
type Options = { destination: EscalationDestinationRead; registryText: () => string | undefined };

/** Every issue-gateway constructor escalate.ts exports, each over the stand-in. */
const CONSTRUCTORS: Record<string, (owner: string, repo: string, gh: Gh, options: Options) => AsyncIssueGateway> = {
  ghIssueGateway: (owner, repo, gh, options) => ghIssueGateway(owner, repo, { ...options, exec: gh.exec }),
  ghIssueGatewayAsync: (owner, repo, gh, options) => ghIssueGatewayAsync(owner, repo, { ...options, exec: gh.execAsync }),
  ghIssueGatewayGraphql: (owner, repo, gh, options) => ghIssueGatewayGraphql(owner, repo, { ...options, exec: gh.execAsync }),
};

/** An empty state directory with no registry row: the route `planDestinationRepository` reports as off. */
function writer(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15500-`));
  const before = process.env[ESCALATION_REPOSITORY_ENV];
  delete process.env[ESCALATION_REPOSITORY_ENV];
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
    if (before === undefined) delete process.env[ESCALATION_REPOSITORY_ENV]; else process.env[ESCALATION_REPOSITORY_ENV] = before;
  });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  return {
    stateDir,
    ledgerPath,
    options: { destination: escalationDestinationAt(stateDir), registryText: () => undefined } satisfies Options,
    rows: () => readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

test("W1-T15500 criterion 1: unrouted writer records escalation unfiled", async (t) => {
  const { ledgerPath, options, rows } = writer(t);
  for (const code of CODE_REPOSITORIES) {
    const [owner, repo] = code.split("/") as [string, string];
    for (const [name, construct] of Object.entries(CONSTRUCTORS)) {
      const gh = acceptingGh();
      const issues = construct(owner, repo, gh, options);
      const url = await withLiveWritesAllowed(() => escalateAsync(escalation("W1-T1"), { issues, ledgerPath, runId: `${name} ${code}` }));
      assert.equal(url, "", `${name} opens no issue for ${code}`);
      assert.deepEqual(gh.creates, [], `${name} runs no create for ${code}`);
    }
    const gh = acceptingGh();
    const issues = ghIssueGateway(owner, repo, { ...options, exec: gh.exec });
    assert.equal(withLiveWritesAllowed(() => escalate(escalation("W1-T1"), { issues, ledgerPath, runId: `sync ${code}` })), "");
    assert.deepEqual(gh.creates, []);
  }
  const unfiled = rows().filter((row) => row.step === "escalation.not_filed");
  assert.equal(unfiled.length, CODE_REPOSITORIES.length * (Object.keys(CONSTRUCTORS).length + 1));
  assert.deepEqual([...new Set(unfiled.map((row) => row.reason))], [NO_ROUTE]);
  assert.equal(rows().some((row) => row.step === "escalation.issue_opened" || row.step === "escalation.failed"), false);
});

test("W1-T15500 criterion 2: named private route files through both gateways", async (t) => {
  const { stateDir, ledgerPath, options, rows } = writer(t);
  const code = CODE_REPOSITORIES[0];
  const [owner, repo] = code.split("/") as [string, string];
  const file = async (name: string) => {
    const gh = acceptingGh();
    const issues = CONSTRUCTORS[name]!(owner, repo, gh, options);
    const url = await withLiveWritesAllowed(() => escalateAsync(escalation("W1-T2"), { issues, ledgerPath, runId: name }));
    return { url, gh };
  };
  const filesInOps = async (route: string) => {
    for (const name of Object.keys(CONSTRUCTORS)) {
      const { url, gh } = await file(name);
      assert.equal(url, `https://github.com/${OPS}/issues/1`, `${name} files on the ${route} route`);
      assert.deepEqual(gh.creates, [OPS], `${name} creates once, in ops, on the ${route} route`);
    }
  };
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: ["decision"] }));
  await filesInOps("plan destination");
  rmSync(join(stateDir, "plan-destination.json"));
  process.env[ESCALATION_REPOSITORY_ENV] = OPS;
  await filesInOps(ESCALATION_REPOSITORY_ENV);
  // The route is what files: without it the same writer opens nothing, anywhere.
  delete process.env[ESCALATION_REPOSITORY_ENV];
  for (const name of Object.keys(CONSTRUCTORS)) {
    const { url, gh } = await file(name);
    assert.deepEqual([url, gh.creates], ["", []], `${name} with the route removed`);
  }
  assert.equal(rows().filter((row) => row.step === "escalation.issue_opened").length, 2 * Object.keys(CONSTRUCTORS).length);
});

test("W1-T15500 criterion 3: unrouted destination never creates on code repository", async (t) => {
  const { options } = writer(t);
  assert.deepEqual(Object.keys(escalateModule).filter((name) => /^gh\w*IssueGateway/.test(name)).sort(), Object.keys(CONSTRUCTORS).sort(),
    "a new issue-gateway constructor joins this guard");
  for (const code of CODE_REPOSITORIES) {
    const [owner, repo] = code.split("/") as [string, string];
    for (const [name, construct] of Object.entries(CONSTRUCTORS)) {
      const gh = acceptingGh();
      const issues = construct(owner, repo, gh, options);
      assert.equal(issueGatewayUnfiled(issues), NO_ROUTE, `${name} for ${code}`);
      // A producer that skips the funnel and calls the gateway itself is refused too.
      await withLiveWritesAllowed(async () => {
        await assert.rejects(async () => issues.create("t", "b", [NEEDS_HUMAN_LABEL]), new RegExp(NO_ROUTE), `${name} create for ${code}`);
      });
      assert.deepEqual(gh.calls, [], `${name} runs no gh call for ${code}`);
    }
  }
});
