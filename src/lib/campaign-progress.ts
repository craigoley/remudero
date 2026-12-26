/**
 * W1-T15819 — the per-campaign progress projection the Console reads. It reports each repo a campaign selects as one of
 * `would-file`, `filed`, `pr-open`, `merged` or `refused`.
 *
 * Source: the campaign's selection over the managed repo set, plus its ledger rows. Every selected repo is `would-file`
 * and moves on a `campaign.shard` row for the same campaign and repo whose `event` is `filed`, `pr_open`, `merged` or
 * `refused` (the latest row wins). A shadow pass writes only `campaign.shadow_pass` rows, so until promotion to real
 * filing every repo reads `would-file`; the latest such row only dates the last pass. A repo the campaign does not
 * select, or has opted out, never appears.
 */
import { CAMPAIGN_SHARD_EVENTS, repoKey, resolveCampaignRepos, type CampaignRecord, type CampaignShardEvent } from "./campaigns.js";
import type { ManagedRepo } from "./managed-repos.js";

export type CampaignRepoState = "would-file" | "filed" | "pr-open" | "merged" | "refused";

export interface CampaignRepoProgress {
  repo: string;
  state: CampaignRepoState;
  /** The refusal reason a `refused` row carried, when it carried one. */
  reason?: string;
}

export interface CampaignProgress {
  campaignId: string;
  repos: CampaignRepoProgress[];
  counts: Record<CampaignRepoState, number>;
  /** The `ts` of the latest shadow pass row for this campaign; absent before the first pass. */
  lastShadowPassAt?: string;
}

/** The closed vocabulary of `campaign.shard` events, declared in campaigns.ts (the writer's module, so there is no import
 *  cycle) and exported here as the one list the writer validates against and the projection reads. */
export { CAMPAIGN_SHARD_EVENTS, type CampaignShardEvent };

/** W1-T16637: pure; whether ledger rows hold a `campaign.promoted` row for the campaign. A campaign with none is still
 *  shadow. The writer in campaigns.ts gates on the same step, but cannot import this module (it imports campaigns.ts). */
export function campaignPromoted(rows: readonly Record<string, unknown>[], campaignId: string): boolean {
  return rows.some((r) => r.campaign_id === campaignId && r.step === "campaign.promoted");
}

const STATE_OF: Readonly<Record<CampaignShardEvent, CampaignRepoState>> = {
  filed: "filed", pr_open: "pr-open", merged: "merged", refused: "refused",
};

/** Derived from {@link CAMPAIGN_SHARD_EVENTS}, never a second list; an event outside it has no entry. */
const EVENT_STATE: Readonly<Record<string, CampaignRepoState>> = Object.fromEntries(
  CAMPAIGN_SHARD_EVENTS.map((event) => [event, STATE_OF[event]]),
);

type Row = Record<string, unknown>;

/** Project one campaign's progress from ledger rows (oldest first) over the managed repo set. */
export function campaignProgress(
  campaign: CampaignRecord,
  managed: readonly ManagedRepo[],
  rows: readonly Row[],
): CampaignProgress {
  const selected = resolveCampaignRepos(campaign, managed).repos.map(repoKey);
  // Every selected repo is `would-file` until a later row moves it: selecting it is what makes it a shard.
  const state = new Map<string, CampaignRepoProgress>(selected.map((repo) => [repo, { repo, state: "would-file" }]));
  const mine = rows.filter((r) => r.campaign_id === campaign.id);
  const pass = mine.filter((r) => r.step === "campaign.shadow_pass").at(-1);
  for (const row of mine) {
    if (row.step !== "campaign.shard" || typeof row.repo !== "string" || typeof row.event !== "string") continue;
    const next = Object.hasOwn(EVENT_STATE, row.event) ? EVENT_STATE[row.event] : undefined;
    if (next === undefined || !selected.includes(row.repo)) continue;
    state.set(row.repo, {
      repo: row.repo, state: next,
      ...(next === "refused" && typeof row.reason === "string" ? { reason: row.reason } : {}),
    });
  }
  const repos = selected.flatMap((repo) => state.get(repo) ?? []);
  const counts: Record<CampaignRepoState, number> = { "would-file": 0, filed: 0, "pr-open": 0, merged: 0, refused: 0 };
  for (const r of repos) counts[r.state] += 1;
  return { campaignId: campaign.id, repos, counts, ...(typeof pass?.ts === "string" ? { lastShadowPassAt: pass.ts } : {}) };
}
