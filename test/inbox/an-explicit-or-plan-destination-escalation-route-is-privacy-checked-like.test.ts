import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ESCALATION_REPOSITORY_ENV, escalationCodeRepository, escalationDestinationAt, ghIssueGateway,
  ghIssueGatewayAsync, ghIssueGatewayGraphql, tryEscalate, tryEscalateAsync, type Escalation,
} from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const CODE = "route-owner/product";
const forms = ["sync", "async", "graphql"] as const;
type Form = typeof forms[number];
type Route = "explicit" | "plan" | "registry" | "none";

function fixture(t: TestContext, route: Route, repository: string, visibility: string | Error) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18911-`));
  const before = process.env[ESCALATION_REPOSITORY_ENV];
  process.env[ESCALATION_REPOSITORY_ENV] = route === "explicit" ? repository : "";
  t.after(() => {
    if (before === undefined) delete process.env[ESCALATION_REPOSITORY_ENV];
    else process.env[ESCALATION_REPOSITORY_ENV] = before;
    rmSync(dir, { recursive: true, force: true });
  });
  if (route === "plan") writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository, kinds: ["task"] }));
  const registry = route === "registry" ? [
    "instances:", "  product:", "    repo: product", `    github_repo: ${CODE}`, `    escalation_repository: ${repository}`,
  ].join("\n") : "instances:\n";
  const calls: string[][] = [];
  const writes: string[] = [];
  const target = route === "none" ? CODE : repository;
  const url = `https://github.com/${target}/issues/1`;
  const exec = (args: string[]): string => {
    calls.push(args);
    if (args.at(-1) === ".private") {
      assert.deepEqual(args, ["api", `repos/${repository}`, "--jq", ".private"]);
      if (visibility instanceof Error) throw visibility;
      return visibility;
    }
    if (args[0] === "label") return "";
    if (args[0] === "issue" && args[1] === "create") {
      assert.equal(args[args.indexOf("--repo") + 1], target);
      writes.push(args[args.indexOf("--body") + 1]!);
      return url;
    }
    if (args[0] === "api" && args[1] === "graphql") {
      if (args.some(arg => arg.startsWith("query=mutation"))) {
        writes.push(args.find(arg => arg.startsWith("body="))!.slice(5));
        return JSON.stringify({ data: { createIssue: { issue: { url } } } });
      }
      assert.ok(args.includes("owner=route-owner"));
      assert.ok(args.includes(`name=${target.split("/")[1]}`));
      if (args.some(arg => arg.includes("pageInfo"))) {
        return JSON.stringify({ data: { repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } });
      }
      const labels = Object.fromEntries(args.filter(arg => /^l\d+=/.test(arg)).map(arg => [arg.split("=")[0], { id: arg }]));
      return JSON.stringify({ data: { repository: { id: "repository-id", ...labels } } });
    }
    if (args[0] === "api" && args[1]?.startsWith(`repos/${target}/issues?`)) return "[]";
    throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
  };
  const ledgerPath = join(dir, "ledger.ndjson");
  const notice: Escalation = {
    class: "MANUAL", taskId: "W1-T18911", summary: "An escalation needs a decision", detail: "Choose the recovery.",
    options: [{ label: "retry", detail: "retry the operation" }], recommendation: "retry",
  };
  const options = {
    // Explicit routes use the default host reader; plan routes use the state-root reader used by host-alert.
    ...(route === "explicit" ? {} : { destination: escalationDestinationAt(dir) }),
    registryText: () => registry,
  };
  const deliver = async (form: Form) => withLiveWritesAllowed(async () => {
    if (form === "sync") return tryEscalate(notice, {
      issues: ghIssueGateway("route-owner", "product", { ...options, exec }), ledgerPath, runId: "route-check",
    });
    const gateway = form === "async" ? ghIssueGatewayAsync : ghIssueGatewayGraphql;
    return tryEscalateAsync(notice, {
      issues: gateway("route-owner", "product", { ...options, exec: async args => exec(args) }), ledgerPath, runId: "route-check",
    });
  });
  return { calls, writes, url, dir, deliver,
    rows: () => readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>),
  };
}

async function refuses(t: TestContext, route: Route, visibility: string | Error, reason: string) {
  for (const form of forms) await t.test(form, async t => {
    const f = fixture(t, route, `route-owner/${route}-${form}-${visibility instanceof Error ? "error" : visibility}`, visibility);
    assert.equal(await f.deliver(form), null);
    assert.deepEqual(f.writes, []);
    assert.ok(f.calls.length > 0, "the visibility read must reach the transport");
    assert.ok(f.calls.every(args => args.at(-1) === ".private"), "no issue or label call may precede a private answer");
    const row = f.rows().find(row => row.step === (form === "sync" ? "escalation.not_filed" : "escalation.failed"));
    assert.ok(row, "the refusal must be recorded");
    if (form === "sync") assert.equal(row.reason, reason);
    else assert.equal(row.error, `no escalation issue is filed: ${reason}`);
    assert.equal(f.rows().some(row => row.step === "escalation.issue_opened"), false);
  });
}

test("W1-T18911 criterion 1: an explicit public escalation repository files nowhere with escalation-repository-public", async t => {
  await refuses(t, "explicit", "false", "escalation-repository-public");
});

test("W1-T18911 criterion 2: a plan destination naming a public repository files nowhere", async t => {
  await refuses(t, "plan", "false", "escalation-repository-public");
});

test("W1-T18911 criterion 3: an unreadable visibility on an explicit or plan-destination route files nowhere", async t => {
  for (const route of ["explicit", "plan"] as const) {
    for (const answer of [new Error("HTTP 404: Not Found"), "null"]) await t.test(`${route}: ${String(answer)}`, async t => {
      await refuses(t, route, answer, "escalation-repository-visibility-unreadable");
    });
  }
});

test("W1-T18911 criterion 4: a private explicit escalation repository still takes its issue", async t => {
  for (const form of forms) await t.test(form, async t => {
    const f = fixture(t, "explicit", `route-owner/private-${form}`, "true");
    assert.equal(await f.deliver(form), f.url);
    assert.equal(f.writes.length, 1);
    assert.equal(escalationCodeRepository(f.writes[0]), CODE);
    assert.equal(f.calls[0]?.at(-1), ".private");
    assert.equal(f.rows().find(row => row.step === "escalation.issue_opened")?.issue_url, f.url);
  });
  await t.test("the default transport reads visibility before filing", async t => {
    const f = fixture(t, "explicit", "route-owner/private-default", "true");
    await withGhShim([
      { when: "--jq .private", stdout: "true" },
      { when: "issues?labels=", stdout: "[]" },
      { when: "issue create", stdout: f.url },
    ], async shim => {
      const issues = ghIssueGateway("route-owner", "product");
      const url = withLiveWritesAllowed(() => issues.create("Decision needed", "Private detail", []));
      assert.equal(url, f.url);
      assert.equal(shim.calls()[0], "api repos/route-owner/private-default --jq .private");
      assert.equal(shim.calls().filter(call => call.startsWith("issue create ")).length, 1);
    });
  });
});

test("W1-T18911 criterion 5: the registry route still refuses a public escalation repository", async t => {
  await refuses(t, "registry", "false", "escalation-repository-public");
});

test("W1-T18911 criterion 6: an unrouted escalation files in its code repository and reads no visibility", async t => {
  for (const form of forms) await t.test(form, async t => {
    const f = fixture(t, "none", "route-owner/unused", new Error("visibility must not be read"));
    assert.equal(await f.deliver(form), f.url);
    assert.equal(f.writes.length, 1);
    assert.equal(f.calls.some(args => args.at(-1) === ".private"), false);
    assert.equal(f.rows().find(row => row.step === "escalation.issue_opened")?.issue_url, f.url);
  });
});
