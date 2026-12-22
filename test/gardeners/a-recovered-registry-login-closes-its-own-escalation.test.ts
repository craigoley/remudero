import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { hostResourceStatePath, parseHeartbeatPayload, runHostResourcePassAsync, type HostResourcePorts } from "#src/lib/host-resource-gardener.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const failedTs = "2026-12-22T10:00:00Z";
const recoveredTs = "2026-12-22T11:00:00Z";
const laterTs = "2026-12-22T12:00:00Z";

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "acr-login-recovery");
  const ledger = join(dir, LEDGER_FILENAME);
  const rows: Array<Record<string, unknown>> = [];
  const escalations: Escalation[] = [];
  const closes: Array<{ url: string; comment: string }> = [];
  let beats: Array<{ host: string; payload: string }> = [];
  const ports: HostResourcePorts = {
    stateDir: dir, clock: fixedClock(Date.parse(laterTs)), planOrigins: () => [],
    readHeartbeats: async () => beats,
    log: (step, extra) => {
      const row = { step, ...extra };
      rows.push(row);
      appendFileSync(ledger, JSON.stringify(row) + "\n");
    },
    escalate: (e) => { escalations.push(e); return `https://github.com/o/r/issues/${escalations.length}`; },
    closeIssue: async (url, comment) => { closes.push({ url, comment }); },
  };
  const pass = async (result: string, ts: string, host = "azure") => {
    const payload = `beat_ts=${laterTs}\nacr_login_result=${result}\nacr_login_ts=${ts}\nacr_login_registry=fixture-registry\nacr_login_reason=session expired\n`;
    assert.equal(parseHeartbeatPayload(payload).acr_login_ts, ts);
    beats = [{ host, payload }];
    await runHostResourcePassAsync(ports);
  };
  const state = () => JSON.parse(readFileSync(hostResourceStatePath(dir), "utf8"));
  const events = (step: string) => rows.filter(row => row.step === `host_resource.${step}`);
  const legacy = () => {
    const saved = state();
    delete saved.acrLogin.azure.issueUrl;
    writeFileSync(hostResourceStatePath(dir), JSON.stringify(saved));
  };
  return { dir, ledger, ports, pass, state, events, legacy, rows, escalations, closes };
}

test("W1-T10786: a recovered registry login closes the issue its failure escalated to", async (t) => {
  for (const evidence of ["episode", "live ledger", "plain rotation", "gzip rotation"] as const) {
    await t.test(evidence, async (t) => {
      const f = fixture(t);
      await f.pass("failed", failedTs);
      assert.equal(f.escalations[0]!.class, "MANUAL");
      const url = f.events("acr_login_failed")[0]!.issue_url;
      assert.equal(f.state().acrLogin.azure.issueUrl, url, "the escalation producer supplies the stored URL");
      await f.pass("failed", "2026-12-22T10:05:00Z");
      if (evidence !== "episode") f.legacy();
      if (evidence === "plain rotation") renameSync(f.ledger, join(f.dir, "ledger.2026-12-22.ndjson"));
      if (evidence === "gzip rotation") {
        writeFileSync(join(f.dir, "ledger.2026-12-22.ndjson.gz"), gzipSync(readFileSync(f.ledger)));
        writeFileSync(f.ledger, "");
      }
      await f.pass("ok", "2026-12-22T09:00:00Z");
      await f.pass("ok", "2026-12-22T10:05:00Z");
      await f.pass("ok", recoveredTs, "mini");
      await f.pass("unknown", recoveredTs);
      assert.equal(f.closes.length, 0, "only a strictly newer successful refresh for the failed host closes");
      await f.pass("ok", recoveredTs);
      assert.equal(f.closes.length, 1);
      assert.equal(f.closes[0]!.url, url);
      assert.match(f.closes[0]!.comment, /Host azure/);
      assert.ok(f.closes[0]!.comment.includes(`acr_login_ts=${recoveredTs}`));
      assert.match(f.closes[0]!.comment, /registry=fixture-registry/);
      assert.deepEqual(f.events("acr_login_cleared"), [{
        step: "host_resource.acr_login_cleared", host: "azure", ts: recoveredTs, registry: "fixture-registry", issue_url: url,
      }]);
      assert.equal(f.events("acr_login_recovered").length, 1);
      assert.deepEqual(f.state().acrLogin.azure, { ts: recoveredTs, result: "ok" });
      await f.pass("ok", recoveredTs);
      await f.pass("ok", laterTs);
      assert.equal(f.closes.length, 1, "restarted passes close once per escalation");
      await f.pass("failed", failedTs);
      assert.equal(f.escalations.length, 1, "old failures cannot reopen the episode");
    });
  }
});

test("W1-T10786: an undelivered registry-login close waits and a later failure escalates again", async (t) => {
  for (const failure of ["missing port", "sync throw", "async rejection", "missing URL", "unreadable ledger", "torn ledger"] as const) {
    await t.test(failure, async (t) => {
      const f = fixture(t);
      await f.pass("failed", failedTs);
      const episode = f.state().acrLogin.azure;
      const deliver = f.ports.closeIssue;
      if (failure === "missing port") f.ports.closeIssue = undefined;
      if (failure === "sync throw") f.ports.closeIssue = () => { throw new Error("close refused"); };
      if (failure === "async rejection") f.ports.closeIssue = async () => { throw new Error("close refused"); };
      if (["missing URL", "unreadable ledger", "torn ledger"].includes(failure)) {
        f.legacy();
        if (failure === "missing URL") writeFileSync(f.ledger, "");
        if (failure === "unreadable ledger") {
          renameSync(f.ledger, join(f.dir, "saved-ledger"));
          mkdirSync(f.ledger);
          f.ports.log = (step, extra) => { f.rows.push({ step, ...extra }); };
        }
        if (failure === "torn ledger") appendFileSync(f.ledger, "{broken\n");
      }
      const pending = f.state().acrLogin.azure;
      await f.pass("ok", recoveredTs);
      assert.equal(f.closes.length, 0);
      assert.deepEqual(f.state().acrLogin.azure, pending, "a failed close retains the entire episode");
      assert.equal(f.events("acr_login_cleared").length, 0);
      assert.equal(f.events("acr_login_clear_failed").length, 1);
      assert.ok(f.events("acr_login_clear_failed")[0]!.error);
      if (failure === "unreadable ledger") renameSync(f.ledger, join(f.dir, "unreadable-ledger"));
      if (["missing URL", "unreadable ledger", "torn ledger"].includes(failure)) {
        writeFileSync(f.ledger, JSON.stringify({ step: "host_resource.acr_login_failed", host: "azure", ts: failedTs, issue_url: episode.issueUrl }) + "\n");
      }
      f.ports.closeIssue = async (url, comment) => {
        assert.equal(f.state().acrLogin.azure.escalatedAt, episode.escalatedAt, "retain the episode until delivery finishes");
        await deliver!(url, comment);
      };
      await f.pass("ok", recoveredTs);
      assert.equal(f.closes.length, 1, "the identical refresh retries the close on the next pass");
      assert.equal(f.closes[0]!.url, episode.issueUrl);
      assert.equal(f.events("acr_login_cleared").length, 1);
      await f.pass("failed", laterTs);
      await f.pass("failed", laterTs);
      assert.equal(f.escalations.length, 2, "a later failure escalates once again");
      assert.equal(f.state().acrLogin.azure.issueUrl, "https://github.com/o/r/issues/2");
    });
  }
});
