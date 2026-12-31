import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createImprovementThread } from "#src/lib/improvement-thread.js";
import { appendProducerLedger } from "#src/lib/ledger.js";
import { improvementOutcomeStateDir, reconcileManagedImprovementEffects } from "#src/lib/opportunity-outcomes.js";
import { withTempDir } from "#src/lib/tmp.js";
import { sourceFixture } from "#test/helpers/improvement-thread-fixture.js";
import { repoRoot } from "#test/helpers/repo-root.js";

test("W1-T19515: improvement_effects.repository_unavailable no longer recurs", async () => {
  await withTempDir("w1-t19515-empty-inbox", async root => {
    const { deps, inboxRoot, request } = sourceFixture(root, {
      planPath: join(repoRoot(), "test", "fixtures", "plan-state-claims", "tasks.yaml"),
    });
    const nativeState = join(inboxRoot, "state"), ledger = join(root, "follow-up.ndjson");
    mkdirSync(nativeState, { recursive: true });
    const projection = join(improvementOutcomeStateDir(deps.stateDir, request.repository, request.instance), "opportunity-outcomes.json");
    for (let pass = 0; pass < 3; pass++) {
      const result = await reconcileManagedImprovementEffects({
        stateDir: deps.stateDir, repoRoot: repoRoot(), repository: request.repository, clock: deps.clock,
        log: (step, fields) => appendProducerLedger(ledger, "DAEMON", { run_id: "w1-t19515", step, ...fields }),
        fetch: () => assert.fail("an instance without saved improvements needs no GitHub reads"),
      });
      assert.deepEqual(result, { state: "reported", expectedScopes: 1, publishedScopes: 1 });
      assert.deepEqual(JSON.parse(readFileSync(projection, "utf8")), []);
      assert.equal(existsSync(ledger), false, "successful empty passes produce no failure or effect event");
      assert.equal(existsSync(join(nativeState, "inbox-proposals.json")), false, "follow-up does not create native proposals");
    }
    const saved = await createImprovementThread(request, deps);
    assert.equal(saved.state, "saved");
    assert.deepEqual(await reconcileManagedImprovementEffects({
      stateDir: deps.stateDir, repoRoot: repoRoot(), repository: request.repository, clock: deps.clock,
      log: (step, fields) => appendProducerLedger(ledger, "DAEMON", { run_id: "w1-t19515", step, ...fields }),
      fetch: () => assert.fail("an unfiled saved conversation needs no GitHub reads"),
    }), { state: "reported", expectedScopes: 1, publishedScopes: 1 });
    const outcomes = JSON.parse(readFileSync(projection, "utf8"));
    assert.equal(outcomes.length, 1, "the first real saved conversation is collected on the next pass");
    assert.equal(outcomes[0].improvement.sourceVerified, true);
    assert.equal(outcomes[0].effect.stage, "conversation_saved");
    const rows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.step), ["opportunity_outcome.effect_observed"]);
  });
});

test("W1-T19515: the symptom is still recorded when its failure occurs", async () => {
  await withTempDir("w1-t19515-unavailable-inbox", async root => {
    const { deps, inboxRoot, request } = sourceFixture(root, {
      planPath: join(repoRoot(), "test", "fixtures", "plan-state-claims", "tasks.yaml"),
    });
    const nativeState = join(inboxRoot, "state"), ledger = join(root, "follow-up.ndjson");
    const projection = join(improvementOutcomeStateDir(deps.stateDir, request.repository, request.instance), "opportunity-outcomes.json");
    mkdirSync(inboxRoot, { recursive: true }); // the instance is mounted here; only its state is missing
    for (const broken of ["missing-state", "malformed", "empty", "wrong-shape", "shards-without-blob"] as const) {
      if (broken !== "missing-state") {
        mkdirSync(nativeState, { recursive: true });
        writeFileSync(join(nativeState, "inbox-proposals.json"), broken === "malformed" ? "{" : broken === "empty" ? "" : "{}");
        if (broken === "shards-without-blob") {
          mkdirSync(join(nativeState, "inbox-proposals.d"));
          rmSync(join(nativeState, "inbox-proposals.json"));
        }
      }
      for (let pass = 0; pass < 2; pass++) {
        assert.deepEqual(await reconcileManagedImprovementEffects({
          stateDir: deps.stateDir, repoRoot: repoRoot(), repository: request.repository, clock: deps.clock,
          log: (step, fields) => appendProducerLedger(ledger, "DAEMON", { run_id: "w1-t19515", step, ...fields }),
          fetch: () => assert.fail("invalid native state cannot fetch evidence"),
        }), { state: "partial", expectedScopes: 1, publishedScopes: 0 });
      }
      const rows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(rows.length, 2, "every failed pass still writes its symptom");
      for (const row of rows) {
        assert.equal(row.step, "improvement_effects.repository_unavailable");
        assert.equal(row.repository, request.repository);
        assert.equal(row.instance, request.instance);
        assert.equal(row.reason, "native follow-up could not be completed");
        assert.match(row.error, broken === "missing-state" || broken === "shards-without-blob" ? /ENOENT/ : /registry is unavailable or invalid/);
      }
      assert.equal(existsSync(projection), false, "failure cannot publish an empty success");
      rmSync(ledger);
    }
  });
});
