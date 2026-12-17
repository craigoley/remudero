import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ESCALATION_REPOSITORY_ENV, escalate, escalateAsync, escalationDestinationAt,
  ghIssueGateway, ghIssueGatewayAsync, ghIssueGatewayGraphql, issueGatewayUnfiled,
  type Escalation,
} from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";

const CODE = "example/product";
const OPS = "example/private-ops";
const REASON = "no-private-escalation-repository";
const FORMS = ["sync", "async", "graphql"] as const;
type Form = typeof FORMS[number];
const notice: Escalation = {
  class: "MANUAL", taskId: "W1-T15500", summary: "operator action required",
  detail: "the fleet needs an operator decision",
  options: [{ label: "inspect", detail: "inspect the failing operation" }], recommendation: "inspect",
};

function fixture(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), "rmd-escalate-private-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const previous = process.env[ESCALATION_REPOSITORY_ENV];
  delete process.env[ESCALATION_REPOSITORY_ENV];
  t.after(() => {
    if (previous === undefined) delete process.env[ESCALATION_REPOSITORY_ENV];
    else process.env[ESCALATION_REPOSITORY_ENV] = previous;
  });
  return state;
}

function transport() {
  const calls: string[][] = [];
  const created: Array<{ repository: string; title: string; body: string; labels: string[] }> = [];
  const ids = new Map<string, string>();
  const exec = (args: string[]): string => {
    calls.push(args);
    const value = (flag: string) => args[args.indexOf(flag) + 1]!;
    if (args[0] === "label") return "";
    if (args[0] === "issue" && args[1] === "create") {
      const repository = value("--repo");
      created.push({ repository, title: value("--title"), body: value("--body"),
        labels: args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!] : []) });
      return `https://github.com/${repository}/issues/1`;
    }
    if (args[0] === "api" && args[1] === "graphql") {
      const fields = args.filter((_, i) => args[i - 1] === "-f");
      const vars = Object.fromEntries(fields.map((field) => {
        const at = field.indexOf("=");
        return [field.slice(0, at), field.slice(at + 1)];
      }));
      if (vars.query!.includes("createIssue(")) {
        const repository = ids.get(vars.repositoryId!);
        assert.ok(repository, "mutation must use the id returned for its repository query");
        created.push({ repository, title: vars.title!, body: vars.body!,
          labels: fields.filter((field) => field.startsWith("labelIds[]=")).map((field) => field.slice(11)) });
        return JSON.stringify({ data: { createIssue: { issue: { url: `https://github.com/${repository}/issues/1` } } } });
      }
      if (vars.query!.includes("issues(labels:")) {
        return JSON.stringify({ data: { repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } });
      }
      const repository = `${vars.owner}/${vars.name}`;
      ids.set("R_PRIVATE", repository);
      const labels = Object.entries(vars).filter(([key]) => /^l\d+$/.test(key));
      return JSON.stringify({ data: { repository: { id: "R_PRIVATE",
        ...Object.fromEntries(labels.map(([key, name]) => [key, { id: name }])) } } });
    }
    if (args[0] === "api" && args[1]!.includes("/issues?")) return "[]";
    throw new Error(`unexpected transport call: ${args.join(" ")}`);
  };
  return { exec, calls, created };
}

function gateway(form: Form, state: string, gh: ReturnType<typeof transport>, code = CODE) {
  const [owner, repo] = code.split("/") as [string, string];
  const destination = escalationDestinationAt(state);
  if (form === "sync") return ghIssueGateway(owner, repo, { destination, exec: gh.exec });
  const opts = { destination, exec: async (args: string[]) => gh.exec(args) };
  return form === "async" ? ghIssueGatewayAsync(owner, repo, opts) : ghIssueGatewayGraphql(owner, repo, opts);
}

test("test/escalate-no-writer-files-on-the-public-code-repository.test.ts: every unrouted writer records an unfiled escalation", async (t) => {
  const state = fixture(t);
  for (const code of [CODE, "craigoley/remudero"]) {
    for (const form of FORMS) {
      const gh = transport(), issues = gateway(form, state, gh, code);
      const ledgerPath = join(state, `${code.split("/")[1]}-${form}.ndjson`);
      const deps = { issues, ledgerPath, runId: "PRIVATE-ROUTE" };
      const url = await withLiveWritesAllowed(() => form === "sync"
        ? escalate(notice, { ...deps, issues: issues as ReturnType<typeof ghIssueGateway> })
        : escalateAsync(notice, deps));
      assert.equal(url, "", `${code} ${form}`);
      const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(rows.filter((row) => row.step === "escalation.not_filed")
        .map((row) => [row.task_id, row.reason]), [[notice.taskId, REASON]]);
      assert.equal(issueGatewayUnfiled(issues), REASON);
      assert.deepEqual(gh.calls, []);
    }
  }
});

test("W1-T15500 criterion 2: environment and plan routes preserve private filing through every gateway", async (t) => {
  const state = fixture(t);
  for (const source of ["environment", "plan"]) {
    writeFileSync(join(state, "plan-destination.json"), JSON.stringify({
      repository: source === "environment" ? "example/unused-plan" : OPS, kinds: ["task"],
    }));
    if (source === "environment") process.env[ESCALATION_REPOSITORY_ENV] = OPS;
    else delete process.env[ESCALATION_REPOSITORY_ENV];
    for (const code of [CODE, OPS]) {
      for (const form of FORMS) {
        const gh = transport(), issues = gateway(form, state, gh, code);
        const url = await withLiveWritesAllowed(() => issues.create("private notice", "private detail", ["needs-human"]));
        assert.equal(url, `https://github.com/${OPS}/issues/1`);
        assert.deepEqual(gh.created, [{ repository: OPS, title: "private notice",
          body: `**Code-Repository:** ${code}\nprivate detail`, labels: ["needs-human"] }]);
        assert.equal(issueGatewayUnfiled(issues), undefined);
      }
    }
  }
});

test("W1-T15500 criterion 3: no unrouted gateway can create an issue on its code repository", async (t) => {
  const state = fixture(t);
  for (const form of FORMS) {
    const gh = transport(), issues = gateway(form, state, gh);
    assert.deepEqual(await issues.listOpen?.("needs-human"), []);
    await withLiveWritesAllowed(async () => {
      await assert.rejects(async () => issues.create("private notice", "private detail", []),
        /no escalation issue is filed: no-private-escalation-repository/);
    });
    assert.deepEqual(gh.created, []);
    assert.deepEqual(gh.calls, [], `${form} must never reach gh issue create or GraphQL createIssue`);
  }
});
