import { escalateIntoPrivate } from "#test/helpers/private-escalation-route.js";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { Task } from "#src/lib/plan.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { buildSweepEffects, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// The registry names a shared repository for a product's alerts, and its visibility is asked first; this file files none.
escalateIntoPrivate("craigoley/remudero-console");

const OWNER = "craigoley";
const PUBLIC = "remudero";
const CONSOLE = "remudero-console";
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const ID = "CONSOLE-T99001";
const relPath = `plan/tasks.d/${ID}-fixture.yaml`;

/** A sweep of the console instance: the daemon starts in the public checkout and `--repo` selects the console checkout. */
function consoleInstance(t: TestContext, planRepos: string[]) {
  const { dir: root } = ownedFixtureDir(t, "product-instance-landing");
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "repos"));
  const seed = { "plan/tasks.yaml": "[]\n", "README.md": root };
  const publicDir = join(root, PUBLIC);
  originWithClone(publicDir, { scope: t, seed });
  const consoleRepo = originWithClone(join(root, "repos", CONSOLE), { scope: t, seed });
  const target = `${OWNER}/${CONSOLE}`;
  const preflights: Array<{ codeRoot?: string; bodyProofRoot?: string }> = [];
  let open = false;
  const effects = buildSweepEffects({
    owner: OWNER, repo: CONSOLE, localRepoName: PUBLIC, repoRoot: publicDir, config: { root } as Config,
    ledgerPath: join(root, "ledger.ndjson"), runId: "product-landing",
    plan: { tasks: planRepos.map((repo, i) => ({ id: `X-T${i + 1}`, repo }) as Task), byId: new Map() },
    ciGateRequired: [], log: () => undefined,
    ghJsonImpl: args => {
      if (args[0] === "pr" && args[1] === "list") return open ? [{ url: `https://github.com/${target}/pull/7`, headRefOid: "x", mergeable: "MERGEABLE", statusCheckRollup: [] }] : [];
      if (args[0] === "pr" && args[1] === "create") { open = true; return `https://github.com/${target}/pull/7`; }
      if (args[0] === "api" && args.includes("PATCH")) return {};
      throw new Error(`unexpected GitHub call: ${args.join(" ")}`);
    },
    planPrPreflightImpl: ((_checkout, _sha, pr) => {
      preflights.push({ codeRoot: pr.codeRoot, bodyProofRoot: pr.bodyProofRoot });
      return GREEN;
    }) satisfies NonNullable<BuildSweepEffectsDeps["planPrPreflightImpl"]>,
  });
  const parked = effects.parkedPr!;
  return {
    publicDir, consoleRepo, preflights,
    land: () => withLiveWritesAllowed(() => parked.landTaskFiles!([{
      relPath, content: `- id: ${ID}\n  repo: ${CONSOLE}\n`, claim: "the landing files it", proof: `grep: ${ID} in ${relPath}`, newFile: true,
    }], parked.planFilingTarget!)),
  };
}

test("W1-T16883 criterion 1: a product instance's task-files landing lints its own tree: no public code root reaches the preflight", async t => {
  const f = consoleInstance(t, [CONSOLE, CONSOLE]);
  await f.land();
  assert.ok(f.preflights.length > 0);
  assert.deepEqual(f.preflights.filter(pr => pr.codeRoot !== undefined || pr.bodyProofRoot !== undefined), []);
});

test("W1-T16883 criterion 2: an instance whose plan holds the public repository's records still lints against the public code root", async t => {
  const f = consoleInstance(t, [CONSOLE, PUBLIC]);
  await f.land();
  assert.ok(f.preflights.length > 0);
  assert.ok(f.preflights.every(pr => pr.codeRoot === f.publicDir && pr.bodyProofRoot === "plan"));
});
