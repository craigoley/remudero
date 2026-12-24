/**
 * W1-T15071 — EVERY DAEMON INSTANCE FILES ITS ESCALATIONS IN PRIVATE OPS.
 *
 * INVARIANT no-public-escalation: no instance opens an escalation issue on a public repository. Each instance's route is
 * its `escalation_repository` row in the instance registry (daemon-instances.yaml), read ahead of its code repository;
 * the issue body names the instance's own repository, and a destination that is public, or whose visibility cannot be
 * read, files nowhere with the reason.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  escalate, escalateAsync, escalationCodeRepository, escalationIssueRepositories, ghIssueGateway, ghIssueGatewayAsync,
  ghIssueGatewayGraphql, issueGatewayRepository, issueGatewayUnfiled, NEEDS_HUMAN_LABEL, type Escalation, type EscalationDestinationRead,
} from "#src/lib/escalate.js";
import { InstanceRegistryError, parseInstanceRegistry, registryEscalationRepository } from "#src/lib/instance-registry.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const OPS = "craigoley/remudero-ops";
const INSTANCES = [
  ["core", "craigoley/remudero"], ["site", "craigoley/remudero-site"], ["console", "craigoley/remudero-console"],
  ["ops", OPS], ["wreckterra", "craigoley/wreckterra"],
] as const;
/** The registry text, every instance naming `escalationRepository`. */
const registryFor = (escalationRepository: string) => `instances:\n${INSTANCES.map(([name, repo]) => [
  `  ${name}:`, `    repo: ${repo.split("/")[1]}`, "    project: remudero", `    github_repo: ${repo}`,
  `    escalation_repository: ${escalationRepository}`,
].join("\n")).join("\n")}\n`;
const REGISTRY = registryFor(OPS);
const registry = () => REGISTRY;
/** No env and no plan destination: the host names no route of its own, so the registry decides. */
const unrouted: EscalationDestinationRead = () => ({ outcome: "unfiled", reason: "no-private-escalation-repository", unrouted: true });

function escalation(taskId: string): Escalation {
  return {
    class: "MANUAL", taskId, summary: `${taskId} needs a decision`, detail: "The review could not evaluate its proofs.",
    options: [{ label: "re-review", detail: "re-run the review" }, { label: "hand-review", detail: "review by hand" }],
    recommendation: "re-review",
  };
}

/** A `gh` stand-in holding issues per repository, and each repository's `.private` answer for those `visibility` names. */
function fakeGh(visibility: Record<string, boolean>) {
  const issues: Array<{ repo: string; number: number; url: string; body: string; labels: string[] }> = [];
  const calls: string[][] = [];
  const exec = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "label") return "";
    if (args[0] === "issue" && args[1] === "create") {
      const repo = args[args.indexOf("--repo") + 1]!, number = issues.length + 1;
      const url = `https://github.com/${repo}/issues/${number}`;
      issues.push({ repo, number, url, body: args[args.indexOf("--body") + 1]!,
        labels: args.flatMap((arg, i) => (arg === "--label" ? [args[i + 1]!] : [])) });
      return `${url}\n`;
    }
    if (args[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(args[1] ?? "")) {
      const repo = args[1]!.slice("repos/".length);
      if (!(repo in visibility)) throw new Error(`HTTP 404: Not Found (${args[1]})`);
      return `${visibility[repo]}\n`;
    }
    if (args[0] === "api") {
      const [, repo, query] = /^repos\/([^/]+\/[^/]+)\/issues\?(.*)$/.exec(args[1]!) ?? [];
      const label = decodeURIComponent(/labels=([^&]*)/.exec(query ?? "")?.[1] ?? "");
      return JSON.stringify(issues.filter((issue) => issue.repo === repo && issue.labels.includes(label))
        .map((issue) => ({ number: issue.number, html_url: issue.url, state: "open", title: "t", body: issue.body })));
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { issues, calls, exec, asyncExec: async (args: string[]) => exec(args) };
}

function ledger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15071-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.ndjson");
  return { path, rows: () => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) };
}

test("W1-T15071 criterion 1: every instance files its escalation in private ops and names its repository", async (t) => {
  // The registry's row is the one shared source: each instance's escalation_repository is private ops.
  const parsed = parseInstanceRegistry(REGISTRY);
  assert.deepEqual(parsed.instances.map((instance) => [instance.name, instance.escalationRepository]), INSTANCES.map(([name]) => [name, OPS]));
  assert.deepEqual(registryEscalationRepository(REGISTRY, "craigoley/Remudero-Site"), { outcome: "named", repository: OPS });
  assert.deepEqual(registryEscalationRepository(REGISTRY, "craigoley/unlisted"), { outcome: "none" });

  const { path, rows } = ledger(t);
  const gh = fakeGh({ [OPS]: true });
  let taskNumber = 0;
  for (const [name, repository] of INSTANCES) {
    const [owner, repo] = repository.split("/") as [string, string];
    const taskId = `W1-T15071-${name}`;
    const issues = ghIssueGateway(owner, repo, { exec: gh.exec, destination: unrouted, registryText: registry });
    assert.equal(issueGatewayRepository(issues), OPS, `${name}: the route is private ops`);
    const url = withLiveWritesAllowed(() => escalate(escalation(taskId), { issues, ledgerPath: path, runId: `RUN-${name}` }));
    taskNumber += 1;
    assert.equal(url, `https://github.com/${OPS}/issues/${taskNumber}`, `${name}: the issue is opened in private ops`);
    const issue = gh.issues.at(-1)!;
    assert.equal(issue.repo, OPS);
    assert.equal(escalationCodeRepository(issue.body), repository, `${name}: the body names the instance's own repository`);
    assert.deepEqual(escalationIssueRepositories(owner, repo, unrouted, registry), repository === OPS ? [OPS] : [OPS, repository],
      `${name}: readers read private ops, then the legacy code repository`);
  }
  assert.deepEqual([...new Set(gh.issues.map((issue) => issue.repo))], [OPS], "no instance's issue is anywhere else");
  assert.equal(gh.calls.some((args) => args[0] === "issue" && args[1] === "create" && !args.includes(OPS)), false);
  assert.equal(rows().filter((row) => row.step === "escalation.issue_opened").length, INSTANCES.length);

  // The async and GraphQL forms take the same route, and the async one files there too.
  for (const form of [ghIssueGatewayAsync, ghIssueGatewayGraphql]) {
    const gateway = form("craigoley", "remudero-site", { exec: gh.asyncExec, destination: unrouted, registryText: registry });
    assert.equal(issueGatewayRepository(gateway), OPS);
  }
  const asyncIssues = ghIssueGatewayAsync("craigoley", "wreckterra", { exec: gh.asyncExec, destination: unrouted, registryText: registry });
  const asyncUrl = await withLiveWritesAllowed(() => escalateAsync(escalation("W1-T15071-async"), { issues: asyncIssues, ledgerPath: path, runId: "RUN-async" }));
  assert.match(asyncUrl, new RegExp(`^https://github\\.com/${OPS}/issues/\\d+$`));
  assert.equal(escalationCodeRepository(gh.issues.at(-1)!.body), "craigoley/wreckterra");
  assert.deepEqual((await asyncIssues.listOpen?.(NEEDS_HUMAN_LABEL))?.map((issue) => escalationCodeRepository(issue.body)), ["craigoley/wreckterra", "craigoley/wreckterra"],
    "an instance's listing holds only its own issues from the shared pool: its sync and its async one");
});

test("W1-T15071 criterion 2: no instance opens an escalation on a public repository", async (t) => {
  const { path, rows } = ledger(t);
  // A row that names a repository that is not owner/name is refused at parse, and files nowhere when read directly.
  assert.throws(() => parseInstanceRegistry(REGISTRY.replace(`escalation_repository: ${OPS}`, "escalation_repository: ../remudero")),
    (error) => error instanceof InstanceRegistryError && error.code === "invalid_escalation_repository");
  const badRow = REGISTRY.replace(`escalation_repository: ${OPS}`, "escalation_repository: ../remudero");
  assert.deepEqual(registryEscalationRepository(badRow, "craigoley/remudero"), { outcome: "unresolved", reason: "invalid_escalation_repository" });
  const refused = ghIssueGateway("craigoley", "remudero", { exec: fakeGh({}).exec, destination: unrouted, registryText: () => badRow });
  assert.equal(issueGatewayUnfiled(refused), "escalation-registry-unreadable: invalid_escalation_repository");

  // A private answer is remembered for a minute, so each case names its own repository.
  const PUBLIC = "craigoley/a-public-repository", UNREADABLE = "craigoley/an-unreadable-repository";
  const cases: Array<[string, Record<string, boolean>, string, string]> = [
    ["public", { [PUBLIC]: false }, "escalation-repository-public", PUBLIC],
    ["unreadable", {}, "escalation-repository-visibility-unreadable", UNREADABLE],
  ];
  for (const [label, visibility, reason, destination] of cases) {
    const registry = () => registryFor(destination);
    for (const [name, repository] of INSTANCES) {
      const [owner, repo] = repository.split("/") as [string, string];
      const gh = fakeGh(visibility);
      const issues = ghIssueGateway(owner, repo, { exec: gh.exec, destination: unrouted, registryText: registry });
      assert.equal(issueGatewayUnfiled(issues), reason, `${name} (${label}): files nowhere with the reason`);
      assert.equal(escalate(escalation(`W1-T15071-${name}-${label}`), { issues, ledgerPath: path, runId: `RUN-${label}-${name}` }), "");
      assert.equal(gh.issues.length, 0, `${name} (${label}): no issue is opened anywhere`);
      assert.equal(gh.calls.some((args) => args[0] === "issue"), false, `${name} (${label}): no issue call, in ops or in the public repository`);

      const gh2 = fakeGh(visibility);
      const asyncIssues = ghIssueGatewayAsync(owner, repo, { exec: gh2.asyncExec, destination: unrouted, registryText: registry });
      await assert.rejects(async () => asyncIssues.create("t", "b", []), new RegExp(`no escalation issue is filed: ${reason}`));
      assert.deepEqual(await asyncIssues.listOpen?.(NEEDS_HUMAN_LABEL), []);
      assert.equal(gh2.calls.some((args) => args[0] === "issue"), false, `${name} (${label}, async): no issue call`);
    }
  }
  const notFiled = rows().filter((row) => row.step === "escalation.not_filed");
  assert.equal(notFiled.length, INSTANCES.length * cases.length);
  assert.deepEqual([...new Set(notFiled.map((row) => row.reason))].sort(), cases.map(([, , reason]) => reason).sort());
  assert.equal(rows().some((row) => row.step === "escalation.issue_opened"), false);
});
