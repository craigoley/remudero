/**
 * W1-T15819 — a campaign record fans ONE spec out into one task per selected managed repo (MASTER-PLAN §3A).
 *
 * A campaign names an id, a spec, an acceptance template, a selector over the managed-repos file and a per-repo
 * opt-out. {@link resolveCampaignRepos} turns that into the managed repos it selects, minus the opt-outs.
 *
 * SHADOW FIRST: {@link campaignShadowPass} resolves the selector and records what it WOULD file — one ledger row and one
 * digest naming every per-repo shard, with whether the repo has a row in `contracts/target-profiles.json` — and files
 * nothing. This module has no filing path at all; promotion to real filing is a separate, later task after one shadow
 * week. It loosens no gate and adds no cap.
 *
 * W1-T16637 — PROMOTION: {@link campaignPromote} writes the one `campaign.promoted` row, and only for a campaign whose
 * ledger rows already hold a shadow pass. {@link appendCampaignShardEvent} refuses every event until that row exists.
 * The one-shadow-week wait is NOT encoded here; it stays an operator ruling.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { systemClock, type Clock } from "./clock.js";
import { appendLedger, type LedgerLine } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { loadManagedRepos, type ManagedRepo } from "./managed-repos.js";
import { readLedgerLines } from "./status.js";
import { targetProfileFor } from "./target-profiles.js";

const text = z.string().min(1);
const repoName = z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'expected "owner/repo"');

/** Which managed repos a campaign selects. Neither key present selects every managed repo; otherwise a repo is selected
 *  when its owner is in `owners` OR its `owner/repo` is in `repos`. A listed repo that is not managed is never selected. */
const selector = z.strictObject({
  owners: z.array(text).optional(),
  repos: z.array(repoName).optional(),
});

const delta = <M extends string, D extends string>(metric: M, direction: D) =>
  z.strictObject({ metric: z.literal(metric), direction: z.literal(direction) });

/** The §3A measurable delta: a closed set of metrics, each accepted only with its own direction. */
const formula = z
  .array(
    z.discriminatedUnion("metric", [
      delta("coverage", "up"),
      delta("mutation-score", "up"),
      delta("cyclomatic-complexity", "down"),
      delta("duplication", "down"),
      delta("new-cves", "zero"),
      delta("fitness-violations", "zero"),
    ]),
  )
  .min(1);

const campaignRecord = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "campaign id: lower-case letters, digits and hyphens"),
  spec: text,
  /** The acceptance template each per-repo shard inherits. */
  acceptance: text,
  selector,
  /** `owner/repo` entries that never receive a shard, however the selector reads. */
  optOut: z.array(repoName).default([]),
  formula: formula.optional(),
});

export type CampaignSelector = z.infer<typeof selector>;
export type CampaignRecord = z.infer<typeof campaignRecord>;

/** Validate a campaign record; an invalid one throws, and nothing downstream reads a half-valid campaign. */
export function parseCampaign(input: unknown): CampaignRecord {
  return campaignRecord.parse(input);
}

/** Read optional campaign specs, refusing the whole load if any file is invalid. */
export function loadCampaigns(root: string): CampaignRecord[] {
  const dir = join(root, "plan", "campaigns");
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const campaigns: CampaignRecord[] = [];
  const ids = new Set<string>();
  for (const file of files.filter((name) => name.endsWith(".yaml")).sort()) {
    const path = join(dir, file);
    try {
      const campaign = parseCampaign(parseYaml(readFileSync(path, "utf8")));
      if (ids.has(campaign.id)) throw new Error(`duplicate campaign id: ${campaign.id}`);
      if (file !== `${campaign.id}.yaml`) throw new Error(`filename must be ${campaign.id}.yaml`);
      ids.add(campaign.id);
      campaigns.push(campaign);
    } catch (error) {
      throw new Error(`${path}: ${(error as Error).message}`, { cause: error });
    }
  }
  return campaigns.sort((a, b) => a.id.localeCompare(b.id));
}

export const repoKey = (r: ManagedRepo): string => `${r.owner}/${r.repo}`;

export interface CampaignSelection {
  /** Selected and not opted out, in managed-repos.json order. */
  repos: ManagedRepo[];
  /** Selected by the selector but removed by the opt-out, in managed-repos.json order. */
  optedOut: ManagedRepo[];
}

/** The managed repos a campaign selects, minus its opt-outs. `managed` is the managed-repos file's set. */
export function resolveCampaignRepos(campaign: CampaignRecord, managed: readonly ManagedRepo[]): CampaignSelection {
  const { owners, repos } = campaign.selector;
  const all = owners === undefined && repos === undefined;
  const selected = managed.filter((m) => all || (owners ?? []).includes(m.owner) || (repos ?? []).includes(repoKey(m)));
  const out = new Set(campaign.optOut);
  return {
    repos: selected.filter((m) => !out.has(repoKey(m))),
    optedOut: selected.filter((m) => out.has(repoKey(m))),
  };
}

/** The shard a campaign would file for one repo. */
export interface CampaignShard {
  repo: string;
  /** The deterministic id the shard would carry: `<campaign id>:<owner>/<repo>`. */
  shard: string;
  /** Whether `contracts/target-profiles.json` has a row for the repo. A repo with none would be refused at preflight. */
  hasProfile: boolean;
}

export interface CampaignShadowResult {
  campaignId: string;
  shards: CampaignShard[];
  optedOut: string[];
  digest: string;
  /** Always 0: a shadow pass has no filing path. */
  filed: 0;
}

export interface CampaignShadowPorts {
  /** The state root whose live ledger under `state/` takes the row. */
  root: string;
  managed?: readonly ManagedRepo[];
  hasProfile?: (r: ManagedRepo) => boolean;
  append?: (path: string, line: LedgerLine) => void;
  clock?: Clock;
}

/** The plain-text digest of a shadow pass: one line per shard it would file. */
export function campaignDigest(campaignId: string, shards: readonly CampaignShard[], optedOut: readonly string[]): string {
  const lines = shards.map((s) => `  would file ${s.shard} (${s.hasProfile ? "profile row" : "no profile row"})`);
  const head = `campaign ${campaignId} (shadow): ${shards.length} shard(s) would be filed, 0 filed`;
  return [head, ...lines, ...(optedOut.length > 0 ? [`  opted out: ${optedOut.join(", ")}`] : [])].join("\n");
}

/**
 * One shadow pass: resolve the selector, then write ONE ledger row and return the digest naming each shard it would
 * file. It files nothing: no task, branch, shard file or pull request is created.
 */
export function campaignShadowPass(campaign: CampaignRecord, deps: CampaignShadowPorts): CampaignShadowResult {
  const managed = deps.managed ?? loadManagedRepos(deps.root);
  const hasProfile = deps.hasProfile ?? ((r: ManagedRepo) => targetProfileFor(r.owner, r.repo) !== undefined);
  const append = deps.append ?? ((path: string, line: LedgerLine) => appendLedger(path, line));
  const at = (deps.clock ?? systemClock).now();
  const selection = resolveCampaignRepos(campaign, managed);
  const shards = selection.repos.map((r): CampaignShard => ({
    repo: repoKey(r), shard: `${campaign.id}:${repoKey(r)}`, hasProfile: hasProfile(r),
  }));
  const optedOut = selection.optedOut.map(repoKey);
  const digest = campaignDigest(campaign.id, shards, optedOut);
  append(join(deps.root, "state", LEDGER_FILENAME), {
    run_id: `campaign-${campaign.id}-${at}`,
    task_id: `campaign:${campaign.id}`,
    step: "campaign.shadow_pass",
    campaign_id: campaign.id,
    mode: "shadow",
    shards,
    opted_out: optedOut,
    filed: 0,
    digest,
  });
  return { campaignId: campaign.id, shards, optedOut, digest, filed: 0 };
}

/** The closed vocabulary of `campaign.shard` events; campaign-progress.ts re-exports it and derives its state map from it. */
export const CAMPAIGN_SHARD_EVENTS = ["filed", "pr_open", "merged", "refused"] as const;
export type CampaignShardEvent = (typeof CAMPAIGN_SHARD_EVENTS)[number];

export interface CampaignShardEventInput {
  /** `owner/repo` of a repo the campaign selects. */
  repo: string;
  /** One of {@link CAMPAIGN_SHARD_EVENTS}. */
  event: string;
  /** Required, non-empty, when `event` is `refused`. */
  reason?: string;
}

type LedgerRow = Record<string, unknown>;

/** Whether `rows` hold a `campaign.shadow_pass` row for the campaign. */
const hasShadowPass = (rows: readonly LedgerRow[], campaignId: string): boolean =>
  rows.some((r) => r.campaign_id === campaignId && r.step === "campaign.shadow_pass");

/** The writer's own gate. The exported pure reader is {@link campaignPromoted} in campaign-progress.ts, which cannot be
 *  imported here: it imports this module at load, and a cycle is a ratcheted defect. */
const isPromoted = (rows: readonly LedgerRow[], campaignId: string): boolean =>
  rows.some((r) => r.campaign_id === campaignId && r.step === "campaign.promoted");

export interface CampaignPromotePorts {
  /** The state root whose live ledger under `state/` takes the row. */
  root: string;
  /** The campaign's ledger rows, oldest first; defaults to the live ledger under `root`. */
  rows?: () => readonly LedgerRow[];
  append?: (path: string, line: LedgerLine) => void;
  clock?: Clock;
}

const liveRows = (root: string): readonly LedgerRow[] =>
  readLedgerLines(join(root, "state", LEDGER_FILENAME)); // ledger-read-intent: live — the promotion record is read from the live ledger.

/**
 * Write the one `campaign.promoted` row. It throws, writing nothing, unless the campaign's ledger rows already hold a
 * `campaign.shadow_pass` row: promotion follows a shadow pass.
 */
export function campaignPromote(campaign: CampaignRecord, deps: CampaignPromotePorts): LedgerLine {
  const rows = (deps.rows ?? (() => liveRows(deps.root)))();
  if (!hasShadowPass(rows, campaign.id)) {
    throw new Error(`campaign ${campaign.id}: cannot be promoted before a shadow pass`);
  }
  const append = deps.append ?? ((path: string, line: LedgerLine) => appendLedger(path, line));
  const at = (deps.clock ?? systemClock).now();
  const row: LedgerLine = {
    run_id: `campaign-${campaign.id}-${at}`,
    task_id: `campaign:${campaign.id}`,
    step: "campaign.promoted",
    campaign_id: campaign.id,
    mode: "filing",
  };
  append(join(deps.root, "state", LEDGER_FILENAME), row);
  return row;
}

export interface CampaignShardEventPorts {
  /** The state root whose live ledger under `state/` takes the row. */
  root: string;
  /** The campaign's ledger rows, oldest first; defaults to the live ledger under `root`. */
  rows?: () => readonly LedgerRow[];
  managed?: readonly ManagedRepo[];
  append?: (path: string, line: LedgerLine) => void;
  clock?: Clock;
}

/**
 * The one writer of a `campaign.shard` row: the row {@link campaignProgress} reads back as that repo's state. It throws
 * BEFORE any append when the event is outside the closed vocabulary, when the campaign does not select the repo (or the
 * repo is opted out), when a `refused` event carries no non-empty reason, or when the campaign has no `campaign.promoted`
 * row (every event, `filed` included). It never writes a shadow-pass row.
 */
export function appendCampaignShardEvent(
  campaign: CampaignRecord,
  deps: CampaignShardEventPorts,
  input: CampaignShardEventInput,
): LedgerLine {
  const { repo, event, reason } = input;
  if (!(CAMPAIGN_SHARD_EVENTS as readonly string[]).includes(event)) {
    throw new Error(`campaign ${campaign.id}: shard event "${event}" is not one of ${CAMPAIGN_SHARD_EVENTS.join(", ")}`);
  }
  const managed = deps.managed ?? loadManagedRepos(deps.root);
  if (!resolveCampaignRepos(campaign, managed).repos.map(repoKey).includes(repo)) {
    throw new Error(`campaign ${campaign.id}: repo ${repo} is not selected by the campaign, or is opted out`);
  }
  if (event === "refused" && (typeof reason !== "string" || reason.trim() === "")) {
    throw new Error(`campaign ${campaign.id}: a refused shard event for ${repo} needs a non-empty reason`);
  }
  if (!isPromoted((deps.rows ?? (() => liveRows(deps.root)))(), campaign.id)) {
    throw new Error(`campaign ${campaign.id}: shard event "${event}" for ${repo} is refused until the campaign is promoted`);
  }
  const append = deps.append ?? ((path: string, line: LedgerLine) => appendLedger(path, line));
  const at = (deps.clock ?? systemClock).now();
  const row: LedgerLine = {
    run_id: `campaign-${campaign.id}-${at}`,
    task_id: `campaign:${campaign.id}`,
    step: "campaign.shard",
    campaign_id: campaign.id,
    repo,
    event,
    ...(reason !== undefined ? { reason } : {}),
  };
  append(join(deps.root, "state", LEDGER_FILENAME), row);
  return row;
}
