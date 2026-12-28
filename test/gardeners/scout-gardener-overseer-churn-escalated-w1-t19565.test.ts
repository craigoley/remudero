import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const START = Date.parse("2026-12-01T00:00:00Z");
const at = (minute: number): number => START + minute * 60_000;
const iso = (minute: number): string => fixedClock(at(minute)).iso();
const symptom = "gardener_overseer.churn_escalated";

function fixture(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  const prs = new Map<number, { created_at: string; mergedAt: number }>();
  let clock = fixedClock(START);
  const escalations: string[] = [];
  const issueUrl = "https://github.com/o/r/issues/1";
  const ports = productionGardenerOverseerPorts({
    stateDir: ledger.dir, repoRoot: REPO_ROOT, owner: "o", repo: "r",
    clock: { now: () => clock.now(), iso: () => clock.iso(), date: () => clock.date() },
    registeredGardenNames: () => ["demo"],
    log: (step, extra) => ledger.append([{ step, ts: clock.iso(), ...extra }]),
    escalate: (finding) => { escalations.push(finding.taskId); return issueUrl; },
    fetch: ([verb, endpoint]) => {
      const match = /^repos\/o\/r\/pulls\/(\d+)(\/files\?per_page=100)?$/.exec(endpoint ?? "");
      assert.ok(verb === "api" && match, endpoint);
      const pr = prs.get(Number(match[1]));
      assert.ok(pr, endpoint);
      if (match[2]) return [{ filename: "durations.json" }];
      const merged = clock.now() >= at(pr.mergedAt);
      return {
        title: "chore: refresh measured durations", created_at: pr.created_at, merged,
        state: merged ? "closed" : "open", merged_at: merged ? iso(pr.mergedAt) : null,
      };
    },
  });
  function propose(n: number, opened: number, reported: number, merged: number): void {
    prs.set(n, { created_at: iso(opened), mergedAt: merged });
    ledger.append([{ step: "demo.scorecard", ts: iso(reported), pr_url: `https://github.com/o/r/pull/${n}`, acting: ["refresh"] }]);
  }
  const pass = (minute: number): void => {
    clock = fixedClock(at(minute));
    runGardenerOverseer(ports);
  };
  const rows = (step: string): Array<Record<string, unknown>> =>
    readFileSync(ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.step === step);

  propose(1, 0, 1, 10);
  propose(2, 40, 41, 60);
  pass(70);
  assert.equal(rows("gardener_overseer.churn").length, 1, "the first repeat issues a debit");
  propose(3, 65, 75, 100);
  pass(80);
  pass(105);
  return { propose, pass, rows, escalations, issueUrl };
}

test("W1-T19565: gardener_overseer.churn_escalated no longer recurs", (t) => {
  const { pass, rows, escalations } = fixture(t);
  pass(110);
  assert.equal(rows("gardener_overseer.churn").length, 2, "the already-open repeat is still debited");
  assert.deepEqual(escalations, [], "a PR opened before the debit could not have been deterred by it");
  assert.deepEqual(rows(symptom), []);
});

test("W1-T19565: the symptom is still recorded when its failure occurs", (t) => {
  const { propose, pass, rows, escalations, issueUrl } = fixture(t);
  propose(4, 115, 116, 125);
  pass(130);
  pass(140);
  assert.deepEqual(escalations, ["demo-gardener-churn"]);
  assert.deepEqual(rows(symptom), [
    { step: symptom, ts: iso(130), gardener: "demo", class: "refresh", run: 4, issue_url: issueUrl },
  ]);
});
