import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import {
  escalate, escalationCodeRepository, escalationIssueRepositories, ghIssueGateway, ghIssueGatewayAsync,
  ghIssueGatewayGraphql, issueGatewayRepository, type Escalation,
} from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { resolveOwnerRepoAt } from "#src/lib/owner-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const engine = resolveOwnerRepoAt(REPO_ROOT);
const ops = "craigoley/remudero-ops";
const alert: Escalation = {
  class: "MANUAL", taskId: "W1-T20715", summary: "Review needs a fresh checkout",
  detail: "The checkout could not be read.",
  options: [{ label: "retry review", detail: "Retry the review in a fresh checkout." }],
  recommendation: "retry review",
};

function productDaemon(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  setProcessEnv(t, { HOME: ledger.dir, RMD_INSTANCE_NAME: "neondrift", RMD_ESCALATION_REPOSITORY: undefined });
  return {
    path: ledger.path,
    receipts: () => readFileSync(ledger.path, "utf8").trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { step: string; reason?: string; run_id: string }),
  };
}

test("W1-T20715: the symptom is still recorded when its failure occurs", (t) => {
  const ledger = productDaemon(t);
  const visibility = t.mock.fn((args: string[]) => {
    assert.deepEqual(args, ["api", `repos/${ops}`, "--jq", ".private"]);
    return "false";
  });
  const issues = ghIssueGateway(engine.owner, engine.repo, { exec: visibility });
  assert.equal(escalate(alert, { issues, ledgerPath: ledger.path, runId: "public-destination" }), "");
  assert.equal(visibility.mock.callCount(), 1);
  assert.deepEqual(ledger.receipts().filter((row) => row.step === "escalation.not_filed").map((row) => [row.run_id, row.reason]),
    [["public-destination", "escalation-repository-public"]]);
});

test("an invalid instance destination is recorded without contacting GitHub", (t) => {
  const ledger = productDaemon(t);
  const issues = ghIssueGateway(engine.owner, engine.repo, {
    registryText: () => "instances:\n  neondrift:\n    github_repo: craigoley/neon-drift\n    escalation_repository: invalid\n",
    exec: (args) => assert.fail(`unexpected GitHub call: ${args.join(" ")}`),
  });
  assert.equal(escalate(alert, { issues, ledgerPath: ledger.path, runId: "invalid-destination" }), "");
  assert.deepEqual(ledger.receipts().filter((row) => row.step === "escalation.not_filed").map((row) => row.reason),
    ["escalation-registry-unreadable: invalid_escalation_repository"]);
});

test("W1-T20715: repeat.escalation-not-filed no longer recurs", (t) => {
  const ledger = productDaemon(t);
  const url = `https://github.com/${ops}/issues/1`;
  const open: { number: number; html_url: string; state: string; title: string; body: string }[] = [];
  const exec = (args: string[]) => {
    if (args[1] === `repos/${ops}`) return "true";
    if (args[1]?.startsWith(`repos/${ops}/issues?`)) return JSON.stringify(open);
    assert.equal(args[args.indexOf("--repo") + 1], ops);
    if (args[0] === "label") return "";
    if (args[0] === "issue" && args[1] === "comment") {
      assert.equal(args[2], url);
      return "";
    }
    assert.deepEqual(args.slice(0, 2), ["issue", "create"]);
    open.push({ number: 1, html_url: url, state: "open", title: args[args.indexOf("--title") + 1]!,
      body: args[args.indexOf("--body") + 1]! });
    return url;
  };

  for (const runId of ["first-pass", "next-pass"]) {
    const issues = ghIssueGateway(engine.owner, engine.repo, { exec });
    assert.equal(withLiveWritesAllowed(() => escalate(alert, { issues, ledgerPath: ledger.path, runId })), url);
  }
  assert.equal(open.length, 1);
  assert.equal(escalationCodeRepository(open[0]?.body), `${engine.owner}/${engine.repo}`);
  assert.deepEqual(ledger.receipts().map((row) => row.step).filter((step) =>
    ["escalation.issue_opened", "escalation.deduped", "escalation.not_filed"].includes(step)),
    ["escalation.issue_opened", "escalation.deduped"]);
  assert.equal(issueGatewayRepository(ghIssueGatewayAsync(engine.owner, engine.repo)), ops);
  assert.equal(issueGatewayRepository(ghIssueGatewayGraphql(engine.owner, engine.repo)), ops);
  assert.deepEqual(escalationIssueRepositories(engine.owner, engine.repo), [ops, `${engine.owner}/${engine.repo}`]);
});
