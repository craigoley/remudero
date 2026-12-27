import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertWriteTiersComplete, type Route } from "#src/lib/service.js";
import { buildServeRoutes, type ServeDeps } from "#src/lib/serve.js";
import type { IssueCloser } from "#src/lib/panel-actions.js";
import type { Plan } from "#src/lib/plan.js";
import type { GitHub } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import type { TraceGithub } from "#src/lib/trace.js";
import type { RatifyCliGateway } from "#src/lib/panel-graph.js";

function baseRoute(overrides: Partial<Route> = {}): Route {
  return { method: "POST", path: "/x", scope: "write", handler: () => {}, ...overrides };
}

test("writeRoutesMissingTier is not exported from service.ts", async () => {
  const service = await import("#src/lib/service.js");
  assert.equal(Object.hasOwn(service, "writeRoutesMissingTier"), false);
  assert.equal(typeof service.assertWriteTiersComplete, "function");
});

test("assertWriteTiersComplete names an untiered write route and not a read route", () => {
  const write = baseRoute({ path: "/v1/unlabeled" });
  const read = baseRoute({ method: "GET", path: "/v1/read-only", scope: "read" });

  assert.throws(() => assertWriteTiersComplete([write, read]), {
    message: "write-scoped route(s) with no declared WriteTier: POST /v1/unlabeled",
  });
  assert.equal(write.tier, undefined);
});

test("assertWriteTiersComplete names only the untiered write route, never the read route", () => {
  const read = baseRoute({ method: "GET", path: "/v1/read-only", scope: "read" });
  const tieredWrite = baseRoute({ path: "/v1/labeled", tier: "low" });
  const untieredWrite = baseRoute({ path: "/v1/unlabeled" });

  assert.doesNotThrow(() => assertWriteTiersComplete([read, tieredWrite]));
  assert.throws(() => assertWriteTiersComplete([read, tieredWrite, untieredWrite]), {
    message: "write-scoped route(s) with no declared WriteTier: POST /v1/unlabeled",
  });
});

test("assertWriteTiersComplete: every route labeled -> does not throw", () => {
  const routes = [baseRoute({ path: "/v1/a", tier: "low" }), baseRoute({ path: "/v1/b", tier: "high" })];
  assert.doesNotThrow(() => assertWriteTiersComplete(routes));
});

// ── the real assembled table ──────────────────────────────────────────────────

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "rmd-write-tier-completeness-"));
}

function fakeTraceGithub(): TraceGithub {
  return { prView: () => null };
}
function fakeIssueCloser(): IssueCloser {
  return { close: () => {} };
}
function fakeRatifyGateway(): RatifyCliGateway {
  return { approve: () => {}, reframe: () => {} };
}
function planOf(): Plan {
  return { tasks: [], byId: new Map() };
}

function depsFor(root: string): ServeDeps {
  mkdirSync(join(root, "state"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  mkdirSync(join(root, "plan"), { recursive: true });
  const planPath = join(root, "plan", "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  return {
    board: { plan: planOf(), ledgerPath, github: fakeGitHub() },
    panelGraph: { root, planPath, ledgerPath, github: fakeTraceGithub(), statusGithub: fakeGitHub(), ratify: fakeRatifyGateway() },
    ledgerPath,
    issues: fakeIssueCloser(),
    fleetControlRoot: root,
    questionsRoot: root,
    tokens: { read: "completeness-read-token", write: "completeness-write-token" },
    log: () => {},
  };
}

test("the real assembled route table passes the tier completeness check", () => {
  const routes = buildServeRoutes(depsFor(tmpRoot()));
  const writeRoutes = routes.filter((r) => r.scope === "write");
  // Positive control: the derivation actually found the write surface this task tiers -- 20 at
  // filing time (rationale fact 2a) -- so an empty `writeRoutes` could never read as "complete".
  assert.ok(writeRoutes.length >= 20, `expected >= 20 write-scoped routes, got ${writeRoutes.length}`);
  assert.doesNotThrow(() => assertWriteTiersComplete(routes));
});
