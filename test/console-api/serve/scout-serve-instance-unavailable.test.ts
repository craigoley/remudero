import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildInstanceGatewayRoutes } from "#src/lib/instance-gateway.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const REGISTRY = ["instances:", "  core:", "    repo: remudero", "    project: remudero", "    github_repo: o/remudero", "    state_dir: /h/core",
  "  site:", "    repo: site", "    project: remudero", "    github_repo: o/site", "    state_dir: /h/site", ""].join("\n");

const PLAN = (title: string): string => `- id: S-T1\n  title: ${title}\n  repo: site\n  type: implement\n  depends_on: []\n  status: queued\n`;

function setup(): { base: string; plan: string } {
  const base = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t18310-`));
  const checkout = join(base, "site", "repos", "site");
  mkdirSync(join(checkout, "plan"), { recursive: true });
  mkdirSync(join(base, "site", "state"), { recursive: true });
  const plan = join(checkout, "plan", "tasks.yaml");
  writeFileSync(plan, PLAN("t"));
  return { base, plan };
}

function boot(base: string, loadPlanFn: (p: string) => ReturnType<typeof loadPlan>): string[] {
  const steps: string[] = [];
  buildInstanceGatewayRoutes([], { registryPath: "/reg", stateBase: base, readText: () => REGISTRY, loadPlan: loadPlanFn,
    log: (step) => void steps.push(step), onAnalyticsCache: (cache) => (cache as { stop?: () => void }).stop?.() });
  return steps;
}

test("W1-T18310: serve.instance_unavailable no longer recurs", (t) => {
  const { base } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  let calls = 0;
  const steps = boot(base, (p) => {
    // A writer rewrites the plan during the first boot read; the settled second read is stable.
    if (calls++ === 0) writeFileSync(p, PLAN("a longer title"));
    return loadPlan(p);
  });
  assert.equal(calls, 2);
  assert.ok(!steps.includes("serve.instance_unavailable"));
});

test("W1-T18310: the symptom is still recorded when its failure occurs", (t) => {
  const { base } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const steps = boot(base, () => { throw new Error("unreadable"); });
  assert.ok(steps.includes("serve.instance_unavailable"));
});
