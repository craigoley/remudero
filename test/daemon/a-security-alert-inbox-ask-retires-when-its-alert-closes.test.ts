import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { runDaemonAlertPoll } from "#src/lib/daemon.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines, STATUS_BOARD_MIN_ROTATIONS, STATUS_BOARD_WINDOW_MS } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const codeAsk = "security-alert:acme-widget-code-scanning-7";
const dependencyAsk = "security-alert:acme-widget-dependabot-7";
const openAlert = { number: 7, state: "open" };

function fixture(t: TestContext) {
  const dir = ownedFixtureDir(t, "alert-inbox-retirement").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const registry = join(dir, "inbox-proposals.json");
  const proposals = (): Array<{ id: string; summary: string; evidenceAnchors: unknown[] }> =>
    JSON.parse(readFileSync(registry, "utf8")).proposals;
  const responses = { code: "[]", dependabot: "[]", private: false };
  const poll = (repository = "acme/widget") => runDaemonAlertPoll({ repository, inboxStateDir: dir, ledgerPath }, {
    engine: () => ({ owner: "acme", repo: "widget" }),
    engineRoot: dir,
    gh: async ([, path]) => {
      if (path === `repos/${repository}`) return JSON.stringify({ private: responses.private });
      if (path.includes("/code-scanning/")) return responses.code;
      if (path.includes("/dependabot/")) return responses.dependabot;
      assert.match(path, /\/secret-scanning\/alerts\?/);
      return "[]";
    },
  });
  return {
    ledgerPath, registry, responses, poll, proposals,
    ids: () => proposals().map((proposal) => proposal.id).sort(),
    retired: () => readLedgerLines(ledgerPath).filter((row) => row.step === "ops.alert_inbox_retired")
      .map(({ proposal_id, source, alert_id }) => ({ proposal_id, source, alert_id })),
  };
}

test("W1-T17660 criterion 1: an ask whose alert closed is retired", async (t) => {
  const f = fixture(t);
  const otherRepo = "acme/widget_";
  const otherAsk = "security-alert:acme-widget-code-scanning-8";
  const operatorAsk = { id: "operator-ask", summary: "Keep this proposal", evidenceAnchors: [] };
  writeFileSync(f.registry, JSON.stringify({ proposals: [operatorAsk] }));
  f.responses.code = JSON.stringify([{ ...openAlert, number: 8 }]);
  await f.poll(otherRepo);
  f.responses.code = JSON.stringify([openAlert]);
  await f.poll();
  assert.deepEqual(f.ids(), [operatorAsk.id, codeAsk, otherAsk]);

  f.responses.code = "[]";
  f.responses.private = true;
  assert.equal((await f.poll()).counts["code-scanning"], 0);
  await f.poll();
  assert.deepEqual(f.ids(), [operatorAsk.id, otherAsk]);
  assert.deepEqual(f.proposals().find((p) => p.id === operatorAsk.id), operatorAsk);
  assert.deepEqual(f.retired(), [{ proposal_id: codeAsk, source: "code-scanning", alert_id: "7" }]);
});

test("W1-T17660 criterion 2: a reopened alert gets its ask again", async (t) => {
  const present = Date.now();
  let now = present;
  t.mock.method(systemClock, "now", () => now);
  t.mock.method(systemClock, "iso", () => new Date(now).toISOString());
  for (const aged of [false, true]) {
    const f = fixture(t);
    now = aged ? present - 2 * STATUS_BOARD_WINDOW_MS : present - 60_000;
    f.responses.dependabot = JSON.stringify([openAlert]);
    assert.equal((await f.poll()).inbox_added, 1);
    now += 1000;
    f.responses.dependabot = "[]";
    await f.poll();
    assert.deepEqual(f.ids(), []);

    assert.equal(rotateLedger(f.ledgerPath, { ceilingBytes: statSync(f.ledgerPath).size - 1, now: () => new Date(now) }).rotated, true);
    assert.ok(readLedgerLines(f.ledgerPath).some((row) => row.step === "ops.alert_inbox"));
    assert.deepEqual(f.retired(), []);
    if (aged) {
      for (let i = 1; i <= STATUS_BOARD_MIN_ROTATIONS; i++) {
        const ts = new Date(present - i * 1000).toISOString();
        const stamp = ts.replace(/[:.]/g, "-");
        writeFileSync(join(dirname(f.ledgerPath), `ledger.${stamp}.ndjson`), `${JSON.stringify({ ts, step: "ops.alert_poll" })}\n`);
      }
    }
    now = present;
    f.responses.dependabot = JSON.stringify([openAlert]);
    assert.equal((await f.poll()).inbox_added, 1, aged ? "older retirement archive" : "recent retirement archive");
    assert.deepEqual(f.ids(), [dependencyAsk]);
    assert.equal((await f.poll()).inbox_added, 0);
  }
});

test("W1-T17660 invariant: an unreadable source retires nothing", async (t) => {
  const f = fixture(t);
  f.responses.code = JSON.stringify([openAlert]);
  f.responses.dependabot = JSON.stringify([openAlert]);
  await f.poll();
  assert.deepEqual(f.ids(), [codeAsk, dependencyAsk]);

  f.responses.code = "[][][";
  f.responses.dependabot = "[]";
  const report = await f.poll();
  assert.deepEqual(report.unreadable.map(({ source }) => source), ["code-scanning"]);
  assert.deepEqual(f.ids(), [codeAsk]);
  assert.deepEqual(f.retired(), [{ proposal_id: dependencyAsk, source: "dependabot", alert_id: "7" }]);
});

test("W1-T17660 invariant: an open alert keeps its ask", async (t) => {
  const f = fixture(t);
  f.responses.code = JSON.stringify([openAlert, { ...openAlert, number: 8 }]);
  await f.poll();
  const original = f.proposals().find((proposal) => proposal.id === codeAsk);
  assert.ok(original);

  f.responses.code = `${JSON.stringify([{ ...openAlert, number: 9 }])}${JSON.stringify([openAlert])}`;
  assert.equal((await f.poll()).inbox_added, 1);
  assert.deepEqual(f.ids(), [codeAsk, "security-alert:acme-widget-code-scanning-9"]);
  assert.deepEqual(f.proposals().find((proposal) => proposal.id === codeAsk), original);
  assert.deepEqual(f.retired(), [{ proposal_id: "security-alert:acme-widget-code-scanning-8", source: "code-scanning", alert_id: "8" }]);
});
