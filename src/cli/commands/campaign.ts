import { campaignShadowPass, loadCampaigns, resolveCampaignRepos } from "../../lib/campaigns.js";
import { loadManagedRepos } from "../../lib/managed-repos.js";
import { UNKNOWN_COMMAND_EXIT_CODE } from "../registry.js";

export function runCampaignVerb(
  rest: string[],
  { checkout, stateRoot, usage }: { checkout: string; stateRoot: () => string; usage: string },
): number {
  const [action, id] = rest;
  if (action === "list" && rest.length === 1) {
    const campaigns = loadCampaigns(checkout);
    if (campaigns.length === 0) return 0;
    stateRoot();
    const managed = loadManagedRepos(checkout);
    for (const campaign of campaigns) {
      console.log(`${campaign.id}\t${resolveCampaignRepos(campaign, managed).repos.length}`);
    }
    return 0;
  }
  if (action === "shadow" && id && rest.length === 2) {
    const campaign = loadCampaigns(checkout).find((record) => record.id === id);
    if (!campaign) {
      console.error(`rmd campaign: unknown campaign: ${id}`);
      return 1;
    }
    const root = stateRoot();
    const managed = loadManagedRepos(checkout);
    console.log(campaignShadowPass(campaign, { root, managed }).digest);
    return 0;
  }
  console.error(usage);
  return UNKNOWN_COMMAND_EXIT_CODE;
}
