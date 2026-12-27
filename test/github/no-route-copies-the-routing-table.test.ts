import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AUTHORITY_TABLE } from "#src/lib/authority.js";
import { bootstrapConfirmed } from "#src/lib/product-build.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import { ProductPlanOperationService } from "#src/lib/product-plan-operation.js";
import { buildProductRepositoryRoutes } from "#src/lib/product-routes.js";
import * as targetConfig from "#src/lib/product-target-config.js";
import { buildServeRoutes } from "#src/lib/serve.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { SPEC } from "#test/helpers/openapi-strict.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: this suite asserts the generated client contract itself.

const retiredPaths = ["/v1/products/runner-config-preview", "/v1/products/runner-config-proposal"];

test("no product route or contract path offers a copy of core's routing table", (t) => {
  const root = ownedFixtureDir(t, "no-routing-table-copy").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const planPath = join(root, "tasks.yaml");
  writeFileSync(ledgerPath, "");
  writeFileSync(planPath, "[]\n");
  const routes = buildServeRoutes({
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github: fakeGitHub() },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: fakeGitHub(),
      ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath, issues: { close: () => {} }, fleetControlRoot: root, questionsRoot: root,
    tokens: { read: "fixture-read", write: "fixture-write" },
  });
  assert.ok(routes.some(route => route.path === "/v1/products/repository"), "production assembly includes product routes");
  assert.ok(SPEC.paths["/v1/products/repository"], "the contract includes product paths");
  for (const path of retiredPaths) {
    assert.deepEqual(routes.filter(route => route.path === path), [], path);
    assert.equal(SPEC.paths[path], undefined, path);
  }
  assert.deepEqual(Object.keys(SPEC.components.schemas).filter(name => name.startsWith("ProductRunnerConfig")), []);
  assert.deepEqual(AUTHORITY_TABLE.filter(row => row.id === "propose-product-runner-config"), []);
  const client = readFileSync(join(REPO_ROOT, "packages/api-client/src/schema.d.ts"), "utf8");
  assert.ok(client.includes('"/v1/products/repository"'), "the generated client includes product paths");
  for (const path of retiredPaths) assert.equal(client.includes(`"${path}"`), false, path);
  assert.equal(client.includes("ProductRunnerConfig"), false);
  const planErrors = JSON.stringify(SPEC.components.schemas.ProductCaseError);
  for (const code of ["runner_config_missing", "runner_config_invalid"]) assert.ok(planErrors.includes(code), code);
});

test("product-target-config exports only the reader of a target's own table", () => {
  assert.deepEqual(Object.keys(targetConfig).sort(), [
    "TARGET_RUNNER_CONFIG_MAX_BYTES", "TARGET_RUNNER_CONFIG_PATH", "readTargetRunnerConfig",
  ]);
  assert.equal(targetConfig.TARGET_RUNNER_CONFIG_PATH, ".remudero/mounts.yaml");
  assert.equal(targetConfig.TARGET_RUNNER_CONFIG_MAX_BYTES, 1024 * 1024);
});

test("retiring the proposal keeps the plan path's reader of a target's own table", async (t) => {
  for (const invalid of [false, true]) await t.test(invalid ? "invalid committed table refuses planning" : "absent table still plans", async (t) => {
    const root = ownedFixtureDir(t, "plan-without-config-proposal").dir;
    const repo = gitRepo({ scope: t });
    if (invalid) {
      mkdirSync(join(repo.dir, ".remudero"));
      writeFileSync(join(repo.dir, targetConfig.TARGET_RUNNER_CONFIG_PATH), "- not a mounts mapping\n");
      repo.git("add", ".remudero/mounts.yaml");
      repo.git("commit", "-qm", "chore: invalid target table fixture");
    }
    const head = repo.git("rev-parse", "HEAD");
    const actor = "clerk:alice";
    const repository = { provider: "github", id: 42, owner: "fixture", name: "target", defaultBranch: "main",
      visibility: "private" as const, verifiedAt: new Date().toISOString() };
    const store = new ProductIntentStore({ root });
    const saved = store.write(actor, { version: "product-intent-v1", requestId: "routing-copy-product-01", expectedRevision: 0,
      brief: { idea: "plan a repository using its own configuration",
        resourceEnvelope: { budgetUsd: 30, maxConcurrentBuilds: 1, existingSetupOnly: true } } });
    assert.ok(saved.ok);
    const productId = saved.value.receipt.productId;
    assert.ok(store.transition(actor, { version: "product-intent-v1", requestId: "routing-copy-binding-01", id: productId,
      expectedRevision: 1, expectedObjectiveRevision: 1, repository }).ok);
    const calls: string[] = [];
    const service = new ProductPlanOperationService({ root, store, bootstrapConfirmed,
      provider: { async read() { return { state: "found", repository }; } },
      target: { async inspect() { return { enrolled: true, head, readmeOnly: false }; }, runnerRegistered: () => true },
      checkout: () => repo.dir, text: async () => JSON.stringify([{ name: "TARGET-T1-first.yaml" }]),
      gateway: { async productPlan(call) { calls.push(call.repoRoot); return { outcome: "queued" }; } },
    });
    const result = await service.execute(actor, { requestId: "routing-copy-plan-0001", productId, expectedRevision: 2, expectedObjectiveRevision: 1 });
    if (invalid) {
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.code, "runner_config_invalid");
      assert.deepEqual(calls, []);
      const journals = join(root, "state/products/v1/plan-operations");
      assert.deepEqual(existsSync(journals) ? readdirSync(journals).filter(name => name.endsWith(".json")) : [], []);
    } else {
      assert.ok(result.ok, JSON.stringify(result));
      assert.deepEqual(calls, [repo.dir]);
      assert.equal(existsSync(join(repo.dir, targetConfig.TARGET_RUNNER_CONFIG_PATH)), false, "planning does not copy a table");
    }
    assert.deepEqual(buildProductRepositoryRoutes({ root }).map(route => route.path).sort(), [
      "/v1/products/repository", "/v1/products/repository-preview",
    ], "the plan reader remains usable after both copy routes retire");
  });
});
