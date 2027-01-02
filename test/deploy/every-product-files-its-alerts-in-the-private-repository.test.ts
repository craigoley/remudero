/** W1-T18240 — the shipped registry sends every product's alerts to the private repository, and a product's garden judges only its own. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  escalateAsync, escalationIssueRepositories, ghIssueGatewayAsync, type EscalationDestinationRead,
} from "#src/lib/escalate.js";
import { parseInstanceRegistry } from "#src/lib/instance-registry.js";
import { withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { productionIssueRevalidationPorts } from "#src/lib/issue-revalidation-garden.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { INSTANCE_REGISTRY_FIXTURE, writeRegistryFixtures } from "#test/helpers/registry-fixtures.js";

const OPS = "craigoley/remudero-ops";
/** A host whose state directory names no plan destination, as every product's does. */
const unrouted: EscalationDestinationRead = () => ({ outcome: "unfiled", reason: "none", unrouted: true });
const shipped = INSTANCE_REGISTRY_FIXTURE;
const products = parseInstanceRegistry(shipped).instances
  .filter((i) => i.live && !["craigoley/remudero", OPS].includes(i.repo));

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-product-alerts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("every live product in the shipped registry opens its alert in the private repository", async (t) => {
  assert.ok(products.some((i) => i.repo === "craigoley/wreckterra") && products.some((i) => i.repo === "craigoley/oley-arcade"));
  const ledgerPath = join(scratch(t), "ledger.ndjson");
  // The shipped text under a made-up owner, over a fake `exec`: no call leaves this process.
  const registryText = () => shipped.replaceAll("craigoley/", "acme/"), pool = "acme/remudero-ops";
  for (const { name, repo } of products) {
    const calls: string[][] = [];
    const exec = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args.includes(".private")) return "true\n";
      return args[1] === "create" ? `https://github.com/${pool}/issues/9\n` : "[]";
    };
    const code = repo.split("/")[1]!;
    const url = await withLiveWritesAllowed(() => escalateAsync({
      taskId: "TST-ALERT", summary: `alert from ${name}`, class: "BLOCKED", detail: "one alert", consequence: "none",
      options: [{ label: "look", detail: "look at it" }], recommendation: "look",
    }, { issues: ghIssueGatewayAsync("acme", code, { exec, destination: unrouted, registryText }), ledgerPath, runId: "TST" }));
    assert.equal(url, `https://github.com/${pool}/issues/9`, name);
    const created = calls.filter((args) => args[0] === "issue" && args[1] === "create").map((args) => args.join(" "));
    assert.equal(created.length, 1, name);
    assert.ok(created[0]!.includes(pool), created[0]);
    assert.ok(created[0]!.includes(`**Code-Repository:** acme/${code}`), "the alert names its product");
  }
});

test("the Console and the Inbox read a product's alerts from the private repository and then its own older ones", () => {
  for (const { repo } of products) {
    const [owner, code] = repo.split("/") as [string, string];
    assert.deepEqual(escalationIssueRepositories(owner, code, unrouted, () => shipped), [OPS, repo]);
  }
});

test("a product's garden judges only its own alerts in the shared private repository", async (t) => {
  const prior = process.env.HOME, route = process.env.RMD_ESCALATION_REPOSITORY;
  process.env.HOME = scratch(t);
  delete process.env.RMD_ESCALATION_REPOSITORY;
  t.after(() => {
    if (prior === undefined) delete process.env.HOME; else process.env.HOME = prior;
    if (route !== undefined) process.env.RMD_ESCALATION_REPOSITORY = route;
  });
  const issue = (number: number, body: string) => ({ number, html_url: `https://github.com/${OPS}/issues/${number}`, title: `alert ${number}`,
    body: `**Task:** TST-${number}\n**Class:** BLOCKED\n${body}`, labels: [], created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" });
  const reads: string[] = [];
  const registry = writeRegistryFixtures(scratch(t));
  const ports = await withInstanceRegistryRuntime(() => productionIssueRevalidationPorts({
    owner: "craigoley", repo: "wreckterra", stateDir: scratch(t), repoRoot: REPO_ROOT, log: () => {}, managedTarget: true,
    clock: fixedClock(Date.parse("2026-12-23T00:00:00Z")),
    referentVerdicts: async () => new Map(), hasReferent: () => false, judgeText: async () => assert.fail("nothing is judged here"),
    readLedgerRows: () => [], issues: { closeWithComment: async () => assert.fail("no close"), comment: async () => assert.fail("no comment") },
    readText: async (args) => {
      reads.push(args[1]!);
      return JSON.stringify([
        issue(1, "**Code-Repository:** craigoley/wreckterra"), issue(2, "**Code-Repository:** craigoley/oley-arcade"), issue(3, ""),
      ]);
    },
  }), { envPath: registry, instanceName: "wreckterra" });
  assert.deepEqual((await ports.listOpenIssues()).map((i) => i.number), [1], "neither another product's nor the private repository's own");
  assert.ok(reads[0]!.startsWith(`repos/${OPS}/issues?`), reads[0]);
});
