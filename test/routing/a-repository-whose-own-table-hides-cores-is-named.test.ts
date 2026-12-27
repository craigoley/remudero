import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { watchSuccessorModels } from "#src/lib/model-availability.js";
import { watchRoutingTableCopies, type RoutingTableCopyAlert } from "#src/lib/routing-table-copies.js";
import { buildRoutingTableCopyAlertHandler } from "#test/helpers/run-task-test.js";
import type { Config } from "#src/lib/config.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "routing-copies").dir;
  mkdirSync(join(root, ".remudero"));
  const text = readFileSync(join(REPO_ROOT, ".remudero/mounts.yaml"), "utf8");
  writeFileSync(join(root, ".remudero/mounts.yaml"), text);
  writeFileSync(join(root, ".remudero/managed-repos.json"), JSON.stringify({ repos: ["org/product", "org/product"] }));
  const table = parse(text);
  const original = table.capabilities.claude_alias_lead.balanced;
  const other = table.capabilities.claude_candidates.balanced.find((model: string) => model !== original);
  table.capabilities.claude_alias_lead.balanced = other;
  const codexOriginal = table.capabilities.codex.balanced.high[0];
  table.capabilities.codex.balanced.high.reverse();
  const codexOther = table.capabilities.codex.balanced.high[0];
  let blob = "first-blob";
  let content = stringify(table);
  const alerts: RoutingTableCopyAlert[] = [];
  const rows: Array<{ step: string; [key: string]: unknown }> = [];
  const requests: string[][] = [];
  const options = {
    checkoutRoot: root, stateDir: join(root, "state"),
    readGithub: async (args: string[]) => {
      requests.push(args);
      return { sha: blob, content: Buffer.from(content).toString("base64"), encoding: "base64" };
    },
    ledger: (row: typeof rows[number]) => { rows.push(row); },
    alert: async (alert: RoutingTableCopyAlert) => { alerts.push(alert); return "https://example.test/issues/1"; },
  };
  return { root, text, table, original, other, codexOriginal, codexOther, alerts, rows, requests, options,
    setFile: (nextContent: string, nextBlob = blob) => { content = nextContent; blob = nextBlob; } };
}

test("a managed repository whose table leads with another model is named once until either table changes", async (t) => {
  const f = fixture(t);
  const pass = () => watchSuccessorModels({ config: { root: f.root, workerProviders: { enabled: [] } } as unknown as Config,
    routingTables: f.options, ledger: f.options.ledger });
  await pass();
  await pass();
  assert.equal(f.alerts.length, 1);
  assert.equal(f.alerts[0].repository, "org/product");
  assert.ok(f.alerts[0].differences.some((d) => d.repositoryModel === f.other && d.coreModel === f.original));
  assert.notEqual(f.codexOriginal, f.codexOther);
  assert.ok(f.alerts[0].differences.some((d) => d.capability === "codex.balanced.high" && d.repositoryModel === f.codexOther && d.coreModel === f.codexOriginal));
  assert.deepEqual(f.requests[0], ["api", "repos/org/product/contents/.remudero/mounts.yaml"]);
  f.setFile(stringify(f.table), "second-blob");
  await pass();
  assert.equal(f.alerts.length, 2);
  const core = parse(f.text);
  core.capabilities.claude_alias_lead.frontier = core.capabilities.claude_candidates.frontier.find((m: string) => m !== core.capabilities.claude_alias_lead.frontier);
  writeFileSync(join(f.root, ".remudero/mounts.yaml"), stringify(core));
  await pass();
  await pass();
  assert.equal(f.alerts.length, 3);
  assert.equal(new Set(f.alerts.map((a) => a.key)).size, 3);
});

test("a corrupt delivery history is reported and replaced after retrying the routing alert", async (t) => {
  const f = fixture(t);
  mkdirSync(f.options.stateDir);
  const historyPath = join(f.options.stateDir, "routing-table-copies.json");
  writeFileSync(historyPath, "{");
  await watchRoutingTableCopies(f.options);
  const refused = f.rows.filter((row) => row.step === "model.successor.refused");
  assert.equal(refused.length, 1);
  assert.equal(refused[0].source, "routing-table-copies-history");
  assert.match(String(refused[0].reason), /^SyntaxError:/);
  assert.equal(f.alerts.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(historyPath, "utf8")), { "org/product": f.alerts[0].key });
  await watchRoutingTableCopies(f.options);
  assert.equal(f.alerts.length, 1, "the repaired history suppresses a duplicate alert");
  assert.equal(f.rows.filter((row) => row.step === "model.successor.refused").length, 1);
});

test("a repository with no table or the same leads raises nothing", async (t) => {
  const f = fixture(t);
  await watchRoutingTableCopies({ ...f.options, readGithub: async () => { throw new Error("gh: Not Found (HTTP 404)"); } });
  f.setFile(f.text);
  await watchRoutingTableCopies(f.options);
  f.setFile("routes: [not a valid mounts table]");
  await watchRoutingTableCopies(f.options);
  assert.equal(f.alerts.length, 0);
  assert.deepEqual(f.rows.map((r) => r.status).filter(Boolean), ["absent", "measured", "rejected"]);
});

test("a repository whose table cannot be read is recorded as unread and not as clean", async (t) => {
  const f = fixture(t);
  for (const failure of [new Error("gh: forbidden (HTTP 403)"), new Error("timeout"), new Error("gh: server error (HTTP 500)")]) {
    await watchRoutingTableCopies({ ...f.options, readGithub: async () => { throw failure; } });
    assert.equal(f.rows.at(-1)?.status, "unread");
    assert.match(String(f.rows.at(-1)?.reason), new RegExp(failure.message.replace(/[()]/g, "\\$&")));
  }
  await watchRoutingTableCopies({ ...f.options, readGithub: async () => ({}) });
  assert.equal(f.rows.at(-1)?.status, "unread");
  assert.equal(f.alerts.length, 0);
  await watchRoutingTableCopies(f.options);
  assert.equal(f.alerts.length, 1, "the next daily pass retries an unread repository");
});

test("an undelivered routing difference is retried and the existing alert names both models", async (t) => {
  const f = fixture(t);
  await watchRoutingTableCopies({ ...f.options, alert: async () => null });
  await watchRoutingTableCopies(f.options);
  assert.equal(f.alerts.length, 1);
  let detail = "";
  const handler = buildRoutingTableCopyAlertHandler({ ledgerPath: join(f.root, "ledger"), runId: "test",
    resolveOwnerRepo: () => ({ owner: "org", repo: "core" }),
    issueGateway: (() => ({})) as never,
    successorEscalate: ((ask: { detail: string }) => { detail = ask.detail; return "https://example.test/issues/1"; }) as never });
  assert.equal(await handler(f.alerts[0]), "https://example.test/issues/1");
  assert.ok(detail.includes("org/product"));
  assert.ok(detail.includes(f.original));
  assert.ok(detail.includes(f.other));
});
