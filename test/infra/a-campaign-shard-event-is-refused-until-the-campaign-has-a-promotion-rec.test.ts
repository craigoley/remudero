import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CAMPAIGN_SHARD_EVENTS, campaignProgress, campaignPromoted } from "#src/lib/campaign-progress.js";
import { appendCampaignShardEvent, campaignPromote, campaignShadowPass, parseCampaign } from "#src/lib/campaigns.js";
import { fixedClock } from "#src/lib/clock.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { makeTempDir } from "#src/lib/tmp.js";

const managed = ["acme/site", "acme/console"].map((name) => {
  const [owner, repo] = name.split("/");
  return { owner: owner!, repo: repo! };
});
const campaign = parseCampaign({
  id: "coverage-raise", spec: "Raise coverage.", acceptance: "Coverage remains green.", selector: { owners: ["acme"] },
});
const clock = fixedClock(1_700_000_000_000);
type Row = Record<string, unknown>;
const shadowRow: Row = { campaign_id: campaign.id, step: "campaign.shadow_pass" };
const promotedRow: Row = { campaign_id: campaign.id, step: "campaign.promoted" };
const rowsOf = (root: string): Row[] =>
  readFileSync(join(root, "state", LEDGER_FILENAME), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
/** What a caller hands the writer: the campaign's rows over the live ledger and its archives. */
const history = (root: string) => (): Row[] =>
  readLedgerUnionRecordsSync(join(root, "state"), { where: (row) => row.campaign_id === campaign.id }).rows;

test("W1-T16637 criterion 1: promoting a campaign with no shadow pass is refused and writes nothing", () => {
  const written: unknown[] = [];
  const append = (_path: string, line: unknown) => written.push(line);
  // Another campaign's shadow pass and this campaign's own non-shadow rows do not count.
  const rows = [{ campaign_id: "other", step: "campaign.shadow_pass" }, { campaign_id: campaign.id, step: "campaign.shard" }];
  assert.throws(() => campaignPromote(campaign, { root: "/unused", rows: () => rows, append, clock }), /shadow pass/);
  assert.deepEqual(written, []);
  const row = campaignPromote(campaign, { root: "/unused", rows: () => [shadowRow], append, clock });
  assert.deepEqual(written, [row]);
  assert.equal(row.step, "campaign.promoted");
  assert.equal(row.task_id, `campaign:${campaign.id}`);
  assert.equal(row.campaign_id, campaign.id);
  assert.equal(row.mode, "filing");
  assert.equal(campaignPromoted([row as Row], campaign.id), true);
  assert.equal(campaignPromoted([row as Row], "other"), false);
});

test("W1-T16637 criterion 2: a shard event is refused before the campaign is promoted and writes nothing", () => {
  const written: unknown[] = [];
  const append = (_path: string, line: unknown) => written.push(line);
  for (const event of CAMPAIGN_SHARD_EVENTS) {
    assert.throws(() => appendCampaignShardEvent(campaign, { root: "/unused", managed, rows: () => [shadowRow], append, clock }, {
      repo: "acme/site", event, ...(event === "refused" ? { reason: "no profile" } : {}),
    }), /until the campaign is promoted/);
  }
  assert.deepEqual(written, []);
  // Over a real state root with no ledger it refuses too, and creates no file.
  const temp = makeTempDir("campaign-unpromoted");
  try {
    assert.throws(() => appendCampaignShardEvent(campaign, { root: temp, managed, rows: () => [], clock }, { repo: "acme/site", event: "filed" }), /until the campaign is promoted/);
    assert.throws(() => readFileSync(join(temp, "state", LEDGER_FILENAME)), /ENOENT/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("W1-T16637 criterion 3: after promotion a shard event is appended and the projection reads it back", () => {
  const temp = makeTempDir("campaign-promoted");
  try {
    assert.throws(() => campaignPromote(campaign, { root: temp, rows: () => [], clock }), /shadow pass/);
    campaignShadowPass(campaign, { root: temp, managed, hasProfile: () => true, clock });
    campaignPromote(campaign, { root: temp, rows: history(temp), clock });
    const row = appendCampaignShardEvent(campaign, { root: temp, managed, rows: history(temp), clock }, { repo: "acme/console", event: "pr_open" });
    assert.equal(row.step, "campaign.shard");
    const rows = rowsOf(temp);
    assert.deepEqual(rows.map((r) => r.step), ["campaign.shadow_pass", "campaign.promoted", "campaign.shard"]);
    assert.deepEqual(campaignProgress(campaign, managed, rows).repos, [
      { repo: "acme/site", state: "would-file" },
      { repo: "acme/console", state: "pr-open" },
    ]);
    // Rotation archives both rows. A caller that reads the archives still finds them, so the campaign stays promoted.
    const path = join(temp, "state", LEDGER_FILENAME);
    for (let i = 0; i < 60; i += 1) appendLedger(path, { run_id: `filler-${i}`, task_id: "filler", step: "filler.noise", pad: "x".repeat(200) });
    assert.equal(rotateLedger(path, { ceilingBytes: 4_000, smoothingWindowMs: 0 }).rotated, true);
    assert.equal(campaignPromoted(history(temp)(), campaign.id), true);
    assert.equal(rowsOf(temp).some((r) => r.step === "campaign.shadow_pass"), false);
    appendCampaignShardEvent(campaign, { root: temp, managed, rows: history(temp), clock }, { repo: "acme/site", event: "merged" });
    assert.equal(rowsOf(temp).at(-1)?.event, "merged");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("W1-T16637 criterion 4: an unpromoted campaign still projects every selected repo would-file", () => {
  const written: Row[] = [];
  const result = campaignShadowPass(campaign, {
    root: "/unused", managed, hasProfile: () => true, clock, append: (_path, line) => written.push(line as Row),
  });
  assert.equal(result.filed, 0);
  assert.deepEqual(written.map((r) => r.step), ["campaign.shadow_pass"]);
  assert.equal(campaignPromoted(written, campaign.id), false);
  assert.deepEqual(campaignProgress(campaign, managed, written).repos, [
    { repo: "acme/site", state: "would-file" },
    { repo: "acme/console", state: "would-file" },
  ]);
  assert.equal(campaignProgress(campaign, managed, [...written, promotedRow]).counts["would-file"], 2);
});

test("W1-T16637 criterion 5: the projection still names exactly four shard states and their event names", () => {
  assert.deepEqual([...CAMPAIGN_SHARD_EVENTS], ["filed", "pr_open", "merged", "refused"]);
  const states = CAMPAIGN_SHARD_EVENTS.map((event, index) => {
    const repo = managed[index % managed.length]!;
    const rows = [{
      campaign_id: campaign.id, step: "campaign.shard", repo: `${repo.owner}/${repo.repo}`, event,
    }];
    return campaignProgress(campaign, managed, rows).repos.find((r) => r.repo === `${repo.owner}/${repo.repo}`)?.state;
  });
  assert.deepEqual(states, ["filed", "pr-open", "merged", "refused"]);
});
