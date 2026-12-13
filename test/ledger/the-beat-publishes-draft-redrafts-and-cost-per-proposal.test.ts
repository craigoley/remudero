/**
 * 2026-12-04: scripts/fleet-heartbeat.sh publishes the inbox draft rung's redraft rate and cost from the newest 100
 * inbox.draft_account rows, so whether a redraft fix worked reads off the beat instead of a host ledger read.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { rotateLedger } from "#src/lib/ledger.js";
import { runBeat } from "#test/helpers/fleet-heartbeat-harness.js";

type Account = { proposal_id?: string; draft_input_key?: string; outcome?: string; attempts?: number; relints?: number; autofixed?: number; escalated?: boolean;
  first_try_clean?: boolean; cost_usd?: number; relint_checks?: Record<string, number>; tokens?: number;
  model_attempts?: Record<string, number>; model_cost_usd?: Record<string, number>; model_tokens?: Record<string, number>;
  contract_misses?: Record<string, number> };
const ACCOUNT = (ts: string, account: Account): string => JSON.stringify({ ts, run_id: "DAEMON-1", step: "inbox.draft_account",
  proposal_id: `p-${ts}`, draft_input_key: "k", outcome: "clean", attempts: 1, relints: 0, autofixed: 0, escalated: false,
  first_try_clean: true, cost_usd: 0, relint_checks: {}, unresolved_checks: [], ...account });

function field(published: string, key: string): string | undefined {
  for (const line of published.split("\n")) if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  return undefined;
}

test("the beat publishes attempts, redrafts, clean rates, cost and the top redraft checks per drafted proposal", () => {
  const published = runBeat({ ledger: [
    ACCOUNT("2026-12-04T01:00:00.000Z", { cost_usd: 0.1 }),
    ACCOUNT("2026-12-04T02:00:00.000Z", { attempts: 3, relints: 2, first_try_clean: false, cost_usd: 0.5,
      relint_checks: { "call-site": 2, "proof-shape": 1 } }),
    ACCOUNT("2026-12-04T03:00:00.000Z", { attempts: 2, relints: 1, autofixed: 1, first_try_clean: false, cost_usd: 0.3,
      relint_checks: { "call-site": 1, sizing: 1 } }),
    ACCOUNT("2026-12-04T04:00:00.000Z", { outcome: "dirty", attempts: 4, relints: 2, escalated: true, first_try_clean: false,
      cost_usd: 1.1, relint_checks: { sizing: 2 } }),
  ] }).published;
  assert.equal(field(published, "draft_quality_verdict"), "collecting — 4 of 100 drafted proposals");
  assert.equal(field(published, "draft_quality_proposals"), "4");
  assert.equal(field(published, "draft_quality_since"), "2026-12-04T01:00:00.000Z");
  assert.equal(field(published, "draft_quality_attempts_per_proposal"), "2.50");
  assert.equal(field(published, "draft_quality_redrafts_per_proposal"), "1.25");
  assert.equal(field(published, "draft_quality_first_try_clean_pct"), "25.0");
  assert.equal(field(published, "draft_quality_clean_pct"), "75.0");
  assert.equal(field(published, "draft_quality_autofix_pct"), "25.0");
  assert.equal(field(published, "draft_quality_escalated_pct"), "25.0");
  assert.equal(field(published, "draft_quality_cost_per_proposal_usd"), "0.5000");
  assert.equal(field(published, "draft_quality_top_checks"), "call-site:3,sizing:3,proof-shape:1", "ties order by name");

  const none = runBeat({ ledger: [] }).published;
  assert.equal(field(none, "draft_quality_verdict"), "collecting — 0 of 100 drafted proposals");
  assert.equal(field(none, "draft_quality_since"), "none");
  assert.equal(field(none, "draft_quality_attempts_per_proposal"), undefined, "no account rows means no rates, never 0");
  assert.equal(field(published, "draft_quality_cost_per_attempt_usd"), undefined, "rows without per-model spend publish no per-attempt keys");
  assert.equal(field(published, "draft_quality_model_mix"), undefined);
});

test("the beat publishes cost and tokens per attempt and the model mix from the rows that carry them", () => {
  const published = runBeat({ ledger: [
    ACCOUNT("2026-12-09T00:00:00.000Z", { attempts: 3, cost_usd: 0.9 }),
    ACCOUNT("2026-12-09T01:00:00.000Z", { attempts: 2, relints: 1, first_try_clean: false, cost_usd: 0.5, tokens: 3_000_000,
      model_attempts: { "gpt-6-luna": 1, "claude-test-large": 1 }, model_cost_usd: { "gpt-6-luna": 0.1, "claude-test-large": 0.4 },
      model_tokens: { "gpt-6-luna": 1_000_000, "claude-test-large": 2_000_000 } }),
    ACCOUNT("2026-12-09T02:00:00.000Z", { attempts: 2, cost_usd: 0.3, tokens: 1_500_000,
      model_attempts: { "gpt-6-luna": 2, "openai/gpt-oss-120b": 0 }, model_cost_usd: { "gpt-6-luna": 0.25, "openai/gpt-oss-120b": 0.05 },
      model_tokens: { "gpt-6-luna": 1_200_000, "openai/gpt-oss-120b": 300_000 } }),
  ] }).published;
  assert.equal(field(published, "draft_quality_cost_per_proposal_usd"), "0.5667", "every row still counts toward cost per proposal");
  assert.equal(field(published, "draft_quality_cost_per_attempt_usd"), "0.2000", "only rows with per-model spend: $0.80 over 4 attempts");
  assert.equal(field(published, "draft_quality_tokens_per_attempt"), "1125000");
  assert.equal(field(published, "draft_quality_model_mix"), "gpt-6-luna:3:0.1167:733333,claude-test-large:1:0.4000:2000000",
    "model:attempts:cost per attempt:tokens per attempt, most attempts first; a rung that answered nothing has no attempt to divide by");
});

test("the beat measures only the newest 100 drafted proposals", () => {
  const rows = [ACCOUNT("2026-12-01T00:00:00.000Z", { attempts: 9, relints: 2, first_try_clean: false, relint_checks: { sizing: 2 } }),
    ...Array.from({ length: 100 }, (_, i) => ACCOUNT(new Date(Date.parse("2026-12-02T00:00:00.000Z") + i * 60_000).toISOString(), {}))];
  const published = runBeat({ ledger: rows }).published;
  assert.equal(field(published, "draft_quality_verdict"), "measured — newest 100 drafted proposals");
  assert.equal(field(published, "draft_quality_since"), "2026-12-02T00:00:00.000Z");
  assert.equal(field(published, "draft_quality_attempts_per_proposal"), "1.00", "the oldest, 101st row is out of the window");
  assert.equal(field(published, "draft_quality_top_checks"), "none");

  // A proposal deferred for cash and resumed on a later poll writes a row per pass: one proposal, its passes summed.
  const passes = [ACCOUNT("2026-12-03T00:00:00.000Z", { proposal_id: "resumed", outcome: "deferred", attempts: 2, relints: 1,
      first_try_clean: false, cost_usd: 0.2, relint_checks: { sizing: 1 } }),
    ...Array.from({ length: 99 }, (_, i) => ACCOUNT(new Date(Date.parse("2026-12-03T01:00:00.000Z") + i * 60_000).toISOString(), {})),
    ACCOUNT("2026-12-04T00:00:00.000Z", { proposal_id: "resumed", attempts: 1, relints: 0, first_try_clean: true, cost_usd: 0.1 })];
  const grouped = runBeat({ ledger: [rows[0], ...passes] }).published;
  assert.equal(field(grouped, "draft_quality_verdict"), "measured — newest 100 drafted proposals", "100 distinct proposals, not 101 rows");
  assert.equal(field(grouped, "draft_quality_since"), "2026-12-03T00:00:00.000Z", "the resumed proposal's first pass counts, the oldest row does not");
  assert.equal(field(grouped, "draft_quality_attempts_per_proposal"), "1.02");
  assert.equal(field(grouped, "draft_quality_redrafts_per_proposal"), "0.01");
  assert.equal(field(grouped, "draft_quality_first_try_clean_pct"), "99.0", "the first pass decides whether the first attempt was clean");
  assert.equal(field(grouped, "draft_quality_clean_pct"), "100.0", "the newest pass decides the outcome");
  assert.equal(field(grouped, "draft_quality_cost_per_proposal_usd"), "0.0030");
  assert.equal(field(grouped, "draft_quality_top_checks"), "sizing:1");

  // A reframe keeps the proposal ID and changes its draft input key: still one proposal, so no newer proposal drops out.
  const reframed = runBeat({ ledger: [rows[0], ...passes.map((row, i) => i === passes.length - 1 ? row.replace('"draft_input_key":"k"',
    '"draft_input_key":"k-reframed"') : row)] }).published;
  assert.equal(field(reframed, "draft_quality_since"), "2026-12-03T00:00:00.000Z", "the reframed proposal holds one slot of the 100");
  assert.equal(field(reframed, "draft_quality_attempts_per_proposal"), "1.02");

  // A reframe gives a proposal a new draft input: two drafts, one proposal, one of the 100 slots.
  const drafts = [ACCOUNT("2026-12-03T00:00:00.000Z", { proposal_id: "reframed", draft_input_key: "before", outcome: "dirty",
      attempts: 2, relints: 1, first_try_clean: false, cost_usd: 0.2, relint_checks: { sizing: 1 } }),
    ...Array.from({ length: 99 }, (_, i) => ACCOUNT(new Date(Date.parse("2026-12-03T01:00:00.000Z") + i * 60_000).toISOString(), {})),
    ACCOUNT("2026-12-04T00:00:00.000Z", { proposal_id: "reframed", draft_input_key: "after", cost_usd: 0.1 })];
  const distinct = runBeat({ ledger: [rows[0], ...drafts] }).published;
  assert.equal(field(distinct, "draft_quality_proposals"), "100");
  assert.equal(field(distinct, "draft_quality_since"), "2026-12-03T00:00:00.000Z", "the reframed proposal's first draft is in the window");
  assert.equal(field(distinct, "draft_quality_attempts_per_proposal"), "1.02", "the 101st proposal is out, not the 100th");
  assert.equal(field(distinct, "draft_quality_redrafts_per_proposal"), "0.01");
  assert.equal(field(distinct, "draft_quality_first_try_clean_pct"), "100.0", "the newest draft decides a reframed proposal");
  assert.equal(field(distinct, "draft_quality_clean_pct"), "100.0");
  assert.equal(field(distinct, "draft_quality_cost_per_proposal_usd"), "0.0030");
  assert.equal(field(distinct, "draft_quality_top_checks"), "sizing:1");
});

test("the beat compares complete draft input keys containing escaped quotes", () => {
  const oldInput = 'operator-note:"quoted"-draft';
  const newestInput = `${oldInput}-reframed`;
  const published = runBeat({ ledger: [
    ACCOUNT("2026-12-03T00:00:00.000Z", { proposal_id: "quoted-reframe", draft_input_key: oldInput,
      outcome: "dirty", attempts: 2, first_try_clean: false }),
    ACCOUNT("2026-12-04T00:00:00.000Z", { proposal_id: "quoted-reframe", draft_input_key: newestInput,
      outcome: "clean", attempts: 1, first_try_clean: true }),
  ] }).published;
  assert.equal(field(published, "draft_quality_proposals"), "1");
  assert.equal(field(published, "draft_quality_first_try_clean_pct"), "100.0",
    "the older dirty draft has a different full input key and cannot override the newest clean draft");
  assert.equal(field(published, "draft_quality_clean_pct"), "100.0");
});

test("a real ledger rotation keeps the draft account rows live for the beat", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-beat-draft-account-"));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const noise = Array.from({ length: 250 }, (_, n) =>
      JSON.stringify({ ts: "2026-12-04T10:00:00.000Z", run_id: "DAEMON-1", step: "sweep.noise", n, pad: "x".repeat(40) }));
    writeFileSync(ledgerPath, [ACCOUNT("2026-12-04T09:00:00.000Z", { attempts: 2, relints: 1, first_try_clean: false }), ...noise].join("\n") + "\n");
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 2000, smoothingWindowMs: 0 }).rotated, true, "setup: the live file rotated");
    const live = readFileSync(ledgerPath, "utf8").split("\n").filter((line) => line !== "");
    const published = runBeat({ ledger: live }).published;
    assert.equal(field(published, "draft_quality_proposals"), "1", "the account row survives rotation");
    assert.equal(field(published, "draft_quality_attempts_per_proposal"), "2.00");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the beat publishes redrafts, cost and tokens per attempt, and the index mode, over only the drafts since the newest boot", () => {
  const BOOT = "2026-12-11T12:00:00.000Z";
  const RECALL = (ts: string, mode: string): string => JSON.stringify({ ts, run_id: "DAEMON-1", step: "inbox.draft_shortlist_recall",
    proposal_id: `r-${ts}`, mode, k: 200, cited: 1, in_shortlist: 1, missed: [] });
  const ledger = [
    ACCOUNT("2026-12-11T10:00:00.000Z", { attempts: 4, relints: 3, first_try_clean: false, cost_usd: 1.2, tokens: 5_000_000 }),
    RECALL("2026-12-11T10:30:00.000Z", "full"),
    JSON.stringify({ ts: BOOT, run_id: "DAEMON-2", step: "daemon.boot", head_sha: "b".repeat(40) }),
    ACCOUNT("2026-12-11T13:00:00.000Z", { attempts: 2, relints: 1, first_try_clean: false, cost_usd: 0.1, tokens: 400_000 }),
    ACCOUNT("2026-12-11T14:00:00.000Z", { cost_usd: 0.04, tokens: 200_000 }),
    RECALL("2026-12-11T14:00:01.000Z", "topk"),
  ];
  const published = runBeat({ ledger }).published;
  assert.equal(field(published, "daemon_boot_ts"), BOOT, "control: the beat reads the boot row");
  assert.equal(field(published, "draft_quality_proposals"), "3", "the 100-proposal window still holds the pre-boot draft");
  assert.equal(field(published, "draft_quality_cost_per_attempt_usd"), "0.1914", "control: the window mixes both sides of the boot, $1.34 over 7 attempts");
  assert.equal(field(published, "draft_quality_boot_proposals"), "2");
  assert.equal(field(published, "draft_quality_boot_redrafts_per_proposal"), "0.50");
  assert.equal(field(published, "draft_quality_boot_cost_per_attempt_usd"), "0.0467", "$0.14 over 3 attempts since the boot");
  assert.equal(field(published, "draft_quality_boot_tokens_per_attempt"), "200000");
  assert.equal(field(published, "draft_quality_boot_index_mode"), "topk");

  const rotated = runBeat({ ledger: ledger.slice(2), rotations: {
    "ledger.2026-12-11T12-30-00-000Z.ndjson.gz": [ACCOUNT("2026-12-11T12:30:00.000Z",
      { attempts: 3, relints: 2, first_try_clean: false, cost_usd: 0.3, tokens: 900_000 }), ledger[3]!],
    "ledger.2026-12-11T10-30-00-000Z.ndjson": [ACCOUNT("2026-12-11T09:00:00.000Z", { attempts: 5, cost_usd: 9, tokens: 1 }), ledger[0]!, ledger[1]!],
  } }).published;
  assert.equal(field(rotated, "draft_quality_boot_proposals"), "3", "a post-boot draft compacted out of the live file still counts, once");
  assert.equal(field(rotated, "draft_quality_boot_redrafts_per_proposal"), "1.00");
  assert.equal(field(rotated, "draft_quality_boot_cost_per_attempt_usd"), "0.0733", "$0.44 over 6 attempts since the boot");
  assert.equal(field(rotated, "draft_quality_boot_tokens_per_attempt"), "250000");
  assert.equal(field(rotated, "draft_quality_proposals"), "2", "control: archived rows stay out of the 100-proposal window");

  const stale = runBeat({ ledger: ledger.slice(0, 3) }).published;
  assert.equal(field(stale, "draft_quality_boot_proposals"), "0", "a boot with no draft since publishes zero proposals");
  assert.equal(field(stale, "draft_quality_boot_cost_per_attempt_usd"), undefined, "and no rate, never 0");
  assert.equal(field(stale, "draft_quality_boot_index_mode"), undefined, "a mode logged before the boot is not the running code's");

  const unbooted = runBeat({ ledger: [ledger[0]!, ledger[3]!] }).published;
  assert.equal(field(unbooted, "draft_quality_boot_proposals"), undefined, "with no boot row the since-boot keys are absent");
});

test("the beat publishes which model missed the fragment contract and how, once rows carry the count", () => {
  const before = runBeat({ ledger: [ACCOUNT("2026-12-13T00:00:00.000Z", { escalated: true })] }).published;
  assert.equal(field(before, "draft_quality_contract_misses"), undefined, "rows written before misses were counted publish nothing, never none");

  const published = runBeat({ ledger: [
    ACCOUNT("2026-12-13T00:00:00.000Z", { escalated: true }),
    ACCOUNT("2026-12-13T01:00:00.000Z", { escalated: true, contract_misses: { "gpt-oss-120b:prose": 1, "claude-haiku-5-5:no-stamp": 1 } }),
    ACCOUNT("2026-12-13T02:00:00.000Z", { escalated: true, contract_misses: { "gpt-oss-120b:prose": 2 } }),
    ACCOUNT("2026-12-13T03:00:00.000Z", { contract_misses: {} }),
  ] }).published;
  assert.equal(field(published, "draft_quality_contract_misses"), "gpt-oss-120b:prose:3,claude-haiku-5-5:no-stamp:1",
    "model:shape:count, most first");

  const clean = runBeat({ ledger: [ACCOUNT("2026-12-13T03:00:00.000Z", { contract_misses: {} })] }).published;
  assert.equal(field(clean, "draft_quality_contract_misses"), "none");
});
