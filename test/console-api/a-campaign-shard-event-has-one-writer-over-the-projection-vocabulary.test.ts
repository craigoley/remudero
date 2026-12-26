import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { campaignProgress } from "#src/lib/campaign-progress.js";
import * as campaigns from "#src/lib/campaigns.js";
import { campaignShadowPass, parseCampaign } from "#src/lib/campaigns.js";
import { fixedClock } from "#src/lib/clock.js";
import { makeTempDir } from "#src/lib/tmp.js";

const managed = ["acme/site", "acme/console", "beta/game"].map((name) => {
  const [owner, repo] = name.split("/");
  return { owner: owner!, repo: repo! };
});
const campaign = parseCampaign({
  id: "coverage-raise",
  spec: "Raise coverage.",
  acceptance: "Coverage remains green.",
  selector: { owners: ["acme", "beta"] },
  optOut: ["beta/game"],
});
const selected = managed.slice(0, 2);
const clock = fixedClock(1_700_000_000_000);
const root = () => makeTempDir("campaign-shard-event");
// The campaign is promoted in every test here, so each refusal below is the one its test names and not W1-T16637's.
const promoted = () => [{ step: "campaign.promoted", campaign_id: campaign.id }];
const appendCampaignShardEvent = (record: campaigns.CampaignRecord, deps: Omit<campaigns.CampaignShardEventPorts, "rows">,
  input: campaigns.CampaignShardEventInput) => campaigns.appendCampaignShardEvent(record, { rows: promoted, ...deps }, input);

test("a shard event appends one campaign.shard row the projection reads back as that state", () => {
  const stateForEvent = { filed: "filed", pr_open: "pr-open", merged: "merged", refused: "refused" } as const;
  const temp = root();
  try {
    for (const [index, event] of (["filed", "pr_open", "merged", "refused"] as const).entries()) {
      const repo = selected[index % selected.length]!.owner + "/" + selected[index % selected.length]!.repo;
      const row = appendCampaignShardEvent(campaign, { root: temp, managed, clock }, {
        repo,
        event,
        ...(event === "refused" ? { reason: "missing profile" } : {}),
      });
      assert.equal(row.step, "campaign.shard");
      assert.equal(row.task_id, "campaign:coverage-raise");
      assert.equal(row.campaign_id, campaign.id);
      assert.equal(row.event, event);
      const stateFiles = readdirSync(join(temp, "state"));
      assert.equal(stateFiles.length, 1);
      const rows = readFileSync(join(temp, "state", stateFiles[0]!), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(rows.length, index + 1);
      assert.deepEqual(
        Object.fromEntries(["run_id", "task_id", "step", "campaign_id", "repo", "event", "reason"].flatMap((key) =>
          Object.hasOwn(row, key) ? [[key, rows.at(-1)[key]]] : [])),
        row,
      );
      assert.equal(campaignProgress(campaign, managed, rows).repos.find((item) => item.repo === repo)?.state, stateForEvent[event]);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("a shard event for an unselected or opted-out repo is refused and writes nothing", () => {
  const rows: unknown[] = [];
  const append = (_path: string, line: unknown) => rows.push(line);
  for (const repo of ["gamma/other", "beta/game", "acme/unmanaged"]) {
    assert.throws(() => appendCampaignShardEvent(campaign, { root: "/unused", managed, append, clock }, { repo, event: "filed" }));
  }
  assert.deepEqual(rows, []);
});

test("a refused shard event with no reason is refused and writes nothing", () => {
  const rows: unknown[] = [];
  const append = (_path: string, line: unknown) => rows.push(line);
  for (const reason of [undefined, "", "  \n "]) {
    assert.throws(() => appendCampaignShardEvent(campaign, { root: "/unused", managed, append, clock }, {
      repo: "acme/site", event: "refused", ...(reason === undefined ? {} : { reason }),
    }));
  }
  assert.deepEqual(rows, []);
});

test("a shard event outside the projection vocabulary is refused and writes nothing", () => {
  const rows: unknown[] = [];
  const append = (_path: string, line: unknown) => rows.push(line);
  for (const event of ["unknown", "constructor", "toString", "__proto__", ""]) {
    assert.throws(() => appendCampaignShardEvent(campaign, { root: "/unused", managed, append, clock }, { repo: "acme/site", event }));
  }
  assert.deepEqual(rows, []);
  const forged = ["constructor", "toString", "__proto__"].map((event) => ({
    step: "campaign.shard", campaign_id: campaign.id, repo: "acme/site", event,
  }));
  assert.equal(campaignProgress(campaign, managed, forged).repos[0]?.state, "would-file");
});

test("a shadow pass still appends one shadow row and projects every selected repo would-file", () => {
  const rows: Record<string, unknown>[] = [];
  const result = campaignShadowPass(campaign, {
    root: "/unused", managed, hasProfile: () => true, clock,
    append: (_path, line) => rows.push(line as Record<string, unknown>),
  });
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!).sort(), ["campaign_id", "digest", "filed", "mode", "opted_out", "run_id", "shards", "step", "task_id"].sort());
  assert.equal(rows[0]?.step, "campaign.shadow_pass");
  assert.equal(rows[0]?.task_id, "campaign:coverage-raise");
  assert.equal(rows[0]?.campaign_id, campaign.id);
  assert.equal(rows[0]?.mode, "shadow");
  assert.deepEqual(campaignProgress(campaign, managed, rows).repos, selected.map((repo) => ({ repo: `${repo.owner}/${repo.repo}`, state: "would-file" })));
  assert.equal(result.filed, 0);
});

test("the projection lets the latest shard row per repo win and ignores unselected repos", () => {
  const rows = [
    { step: "campaign.shard", campaign_id: campaign.id, repo: "acme/site", event: "filed" },
    { step: "campaign.shard", campaign_id: campaign.id, repo: "acme/site", event: "pr_open" },
    { step: "campaign.shard", campaign_id: campaign.id, repo: "acme/console", event: "merged" },
    { step: "campaign.shard", campaign_id: campaign.id, repo: "beta/game", event: "refused", reason: "opted out" },
    { step: "campaign.shard", campaign_id: campaign.id, repo: "gamma/other", event: "merged" },
    { step: "campaign.shard", campaign_id: campaign.id, repo: "acme/console", event: "unknown" },
  ];
  assert.deepEqual(campaignProgress(campaign, managed, rows).repos, [
    { repo: "acme/site", state: "pr-open" },
    { repo: "acme/console", state: "merged" },
  ]);
});
