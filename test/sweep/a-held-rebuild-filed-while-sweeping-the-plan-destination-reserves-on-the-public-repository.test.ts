import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { planRoundExhaustedRemedy } from "#src/lib/parked-pr-remedy.js";
import { buildSweepEffects } from "#src/lib/sweep.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OWNER = "craigoley";
const PUBLIC = "remudero";
const OPS = "remudero-ops";
const NEXT_ID = "W1-T15151";
const REFUSAL = /public-reservation-git-unavailable: .*no task id is reserved \(W1-T14466\)/;

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "plan-destination-reservation");
  mkdirSync(join(root, "repos"));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "plan-destination.json"),
    JSON.stringify({ repository: `${OWNER}/${OPS}`, kinds: ["task"] }));
  const publicCheckout = originWithClone(join(root, PUBLIC), { scope: t, seed: { "plan/tasks.yaml": "- id: W1-T15150\n" } });
  const opsCheckout = originWithClone(join(root, "repos", OPS), { scope: t, seed: { "plan/tasks.yaml": "- id: W1-T15100\n" } });
  for (const { clone } of [publicCheckout, opsCheckout]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  const host = (repo: string, localRepoName: string, repoRoot: string) => buildSweepEffects({
    owner: OWNER, repo, localRepoName, repoRoot,
    config: { root } as Config, ledgerPath: join(root, "ledger.ndjson"), runId: "reservation-fixture",
    plan: { tasks: [], byId: new Map() } as never, ciGateRequired: [], log: () => {},
    reloadPlanForFixImpl: () => undefined, readJsonImpl: async () => assert.fail("unexpected GitHub read"),
  }).parkedPr!;
  const refs = (checkout: typeof publicCheckout) => checkout.origin.git("ls-remote", ".", "refs/rmd-id/*");
  return { root, publicCheckout, opsCheckout, host, refs };
}

test("W1-T14466 criterion 1: sweeping the plan destination reserves and reads the id through the public git", async t => {
  const { publicCheckout, opsCheckout, host, refs } = fixture(t);
  const swept = host(OPS, PUBLIC, publicCheckout.clone.dir);
  let anchor = "";
  const id = await swept.reserveTaskId(swept.planFilingTarget!, (_id, sha) => { anchor = sha; });

  assert.equal(id, NEXT_ID, "the next number comes from the public plan, not the destination's");
  assert.equal(refs(publicCheckout), `${anchor}\trefs/rmd-id/${NEXT_ID}`);
  assert.equal(refs(opsCheckout), "");
  assert.equal(await swept.reservationHeld!(id, anchor, swept.planFilingTarget!), true);
});

test("W1-T14466 criterion 2: with no public git the remedy refuses by name and reserves nothing", async t => {
  const { root, publicCheckout, opsCheckout, host, refs } = fixture(t);
  const notCloned = join(root, "not-cloned");
  const unavailable = [
    { name: "the public checkout is absent", swept: host(OPS, PUBLIC, notCloned) },
    { name: "the sweep's own repository is the destination", swept: host(OPS, OPS, opsCheckout.clone.dir) },
  ];

  for (const { name, swept } of unavailable) {
    const prUrl = `https://github.com/${OWNER}/${OPS}/pull/17`;
    const rows: Record<string, unknown>[] = [];
    const result = await planRoundExhaustedRemedy({
      prNumber: 17, prUrl, headSha: "4".repeat(40), isPlanFiling: true, unmetCriteria: [],
      planFiles: ["plan/tasks.d/W1-T15099-plan-filing.yaml"],
    }, { redChecks: ["ops-gate"], violations: [], refusal: "fixture refusal" }, [], {
      ...swept,
      readHeldRebuilds: async () => [],
      readPrFiles: async () => [],
      closePr: async () => assert.fail(`${name}: the parked pull request keeps its state`),
      landTaskFiles: async () => assert.fail(`${name}: nothing lands without an id`),
    }, { runId: "reservation-fixture", ledgerTaskId: "PR-17", nowIso: "2026-02-04T00:00:00Z", append: row => { rows.push(row); } });

    assert.match(result.error ?? "", REFUSAL, name);
    assert.deepEqual(rows.map(row => row.outcome), ["refused"], name);
    await assert.rejects(async () => swept.reservationHeld!(NEXT_ID, "a".repeat(40), swept.planFilingTarget!), REFUSAL, name);
  }
  assert.equal(refs(opsCheckout), "", "never reserved on the plan destination");
  assert.equal(refs(publicCheckout), "");
});

test("W1-T14466 criterion 3: a public sweep reserves through its own checkout, with the destination named", async t => {
  const { publicCheckout, opsCheckout, host, refs } = fixture(t);
  const swept = host(PUBLIC, PUBLIC, publicCheckout.clone.dir);
  let anchor = "";
  const id = await swept.reserveTaskId(swept.planFilingTarget!, (_id, sha) => { anchor = sha; });

  assert.equal(id, NEXT_ID);
  assert.equal(refs(publicCheckout), `${anchor}\trefs/rmd-id/${NEXT_ID}`);
  assert.equal(refs(opsCheckout), "");
  assert.equal(await swept.reservationHeld!(id, anchor, swept.planFilingTarget!), true);
});
