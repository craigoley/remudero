/**
 * W1-T15819 — a campaign record fans one spec out into one task per selected managed repo, in shadow first. Each test
 * runs the real resolver, shadow pass and projection over a temporary state root; the shadow pass appends through the
 * real ledger writer.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { campaignProgress } from "#src/lib/campaign-progress.js";
import { campaignShadowPass, parseCampaign, resolveCampaignRepos } from "#src/lib/campaigns.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { makeTempDir } from "#src/lib/tmp.js";

const MANAGED = ["acme/site", "acme/console", "beta/game", "beta/arcade"];

/** A state root whose `.remudero/managed-repos.json` lists MANAGED. */
function world() {
  const root = makeTempDir("campaigns");
  mkdirSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(join(root, ".remudero", "managed-repos.json"), JSON.stringify({ repos: MANAGED }));
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const spec = (extra: Record<string, unknown> = {}) => parseCampaign({
  id: "coverage-raise", spec: "Raise the coverage ratchet by one point.", acceptance: "Coverage does not fall.",
  selector: {}, ...extra,
});
const managed = MANAGED.map((m) => { const [owner, repo] = m.split("/"); return { owner, repo }; });
const names = (rs: { owner: string; repo: string }[]) => rs.map((r) => `${r.owner}/${r.repo}`);

test("W1-T15819: a campaign selector resolves its managed repos minus opt-outs", () => {
  assert.deepEqual(names(resolveCampaignRepos(spec(), managed).repos), MANAGED, "an empty selector selects every managed repo");
  const byOwner = resolveCampaignRepos(spec({ selector: { owners: ["beta"] } }), managed);
  assert.deepEqual(names(byOwner.repos), ["beta/game", "beta/arcade"]);
  const mixed = resolveCampaignRepos(spec({ selector: { owners: ["beta"], repos: ["acme/site", "gamma/unmanaged"] }, optOut: ["beta/arcade"] }), managed);
  assert.deepEqual(names(mixed.repos), ["acme/site", "beta/game"], "an unmanaged listed repo is never selected, an opt-out is removed");
  assert.deepEqual(names(mixed.optedOut), ["beta/arcade"]);
  // An opt-out of a repo the selector never picked removes nothing and is not reported as opted out.
  const stray = resolveCampaignRepos(spec({ selector: { repos: ["acme/site"] }, optOut: ["beta/game"] }), managed);
  assert.deepEqual([names(stray.repos), names(stray.optedOut)], [["acme/site"], []]);
  assert.throws(() => parseCampaign({ id: "Bad Id", spec: "x", acceptance: "y", selector: {} }));
  assert.throws(() => parseCampaign({ id: "ok", spec: "x", acceptance: "y", selector: { repos: ["not-a-repo"] } }));
});

test("W1-T15819: a shadow campaign pass names the shards it would file and files nothing", () => {
  const w = world();
  try {
    const campaign = spec({ selector: { owners: ["acme", "beta"] }, optOut: ["beta/arcade"] });
    const hasProfile = (r: { owner: string; repo: string }) => r.repo === "site";
    const result = campaignShadowPass(campaign, { root: w.root, hasProfile, clock: { now: () => 1_700_000_000_000, date: () => new Date(1_700_000_000_000), iso: () => new Date(1_700_000_000_000).toISOString() } });

    assert.deepEqual(result.shards, [
      { repo: "acme/site", shard: "coverage-raise:acme/site", hasProfile: true },
      { repo: "acme/console", shard: "coverage-raise:acme/console", hasProfile: false },
      { repo: "beta/game", shard: "coverage-raise:beta/game", hasProfile: false },
    ]);
    assert.equal(result.filed, 0);
    assert.deepEqual(result.optedOut, ["beta/arcade"]);
    for (const line of ["would file coverage-raise:acme/site (profile row)", "would file coverage-raise:beta/game (no profile row)", "opted out: beta/arcade"]) {
      assert.ok(result.digest.includes(line), `digest names: ${line}\n${result.digest}`);
    }

    // Exactly one ledger row, carrying the same shards and digest.
    const rows = readFileSync(join(w.root, "state", LEDGER_FILENAME), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].step, "campaign.shadow_pass");
    assert.equal(rows[0].campaign_id, "coverage-raise");
    assert.equal(rows[0].mode, "shadow");
    assert.equal(rows[0].filed, 0);
    assert.deepEqual(rows[0].shards, result.shards);
    assert.equal(rows[0].digest, result.digest);

    // Nothing else was written: no plan shard, branch record or task file under the root.
    assert.deepEqual(readdirSync(w.root).sort(), [".remudero", "state"]);
    assert.deepEqual(readdirSync(join(w.root, "state")), [LEDGER_FILENAME]);
    assert.equal(existsSync(join(w.root, "plan")), false);
  } finally { w.dispose(); }
});

test("W1-T15819: a shadow campaign pass reads the real profile table by default", () => {
  const w = world();
  try {
    writeFileSync(join(w.root, ".remudero", "managed-repos.json"), JSON.stringify({ repos: ["craigoley/remudero", "acme/site"] }));
    const result = campaignShadowPass(spec(), { root: w.root });
    assert.deepEqual(result.shards.map((s) => [s.repo, s.hasProfile]), [["craigoley/remudero", true], ["acme/site", false]]);
  } finally { w.dispose(); }
});

test("W1-T15819: the campaign progress projection reports each repo's state", () => {
  const campaign = spec({ selector: { owners: ["acme", "beta"] }, optOut: ["beta/arcade"] });
  const shard = (repo: string, event: string, extra: Record<string, unknown> = {}) =>
    ({ step: "campaign.shard", campaign_id: "coverage-raise", repo, event, ...extra });

  const before = campaignProgress(campaign, managed, []);
  assert.deepEqual(before.repos.map((r) => [r.repo, r.state]), [["acme/site", "would-file"], ["acme/console", "would-file"], ["beta/game", "would-file"]]);
  assert.equal(before.lastShadowPassAt, undefined);

  const rows = [
    { step: "campaign.shadow_pass", campaign_id: "coverage-raise", ts: "2026-12-09T00:00:00.000Z" },
    shard("acme/site", "filed"),
    shard("acme/site", "pr_open"),
    shard("acme/console", "merged"),
    shard("beta/game", "refused", { reason: "no profile row" }),
    shard("beta/arcade", "merged"), // opted out: never reported
    shard("gamma/other", "merged"), // not selected: never reported
    { step: "campaign.shard", campaign_id: "another-campaign", repo: "acme/console", event: "refused" },
    shard("acme/console", "unknown-event"),
  ];
  const after = campaignProgress(campaign, managed, rows);
  assert.deepEqual(after.repos, [
    { repo: "acme/site", state: "pr-open" },
    { repo: "acme/console", state: "merged" },
    { repo: "beta/game", state: "refused", reason: "no profile row" },
  ]);
  assert.deepEqual(after.counts, { "would-file": 0, filed: 0, "pr-open": 1, merged: 1, refused: 1 });
  assert.equal(after.lastShadowPassAt, "2026-12-09T00:00:00.000Z");

  const filedOnly = campaignProgress(campaign, managed, [shard("acme/site", "filed")]);
  assert.deepEqual(filedOnly.repos[0], { repo: "acme/site", state: "filed" });
  assert.equal(filedOnly.counts["would-file"], 2);
});
