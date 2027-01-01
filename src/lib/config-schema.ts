/** The shared provider identity; config re-exports it for existing consumers.
 *
 * W1-T3607: THE CATEGORY IS HOW A DEPLOYMENT IS PAID FOR, NOT WHAT LICENCE IT SHIPS UNDER. "openweight"
 * mis-sorted a candidate like gpt-5-nano (proprietary, cash-billed) — a reader trusting the key name had
 * to conclude either that it is open-weight (false) or that it does not belong on this ladder (a decision
 * NOT to save money). "cash" is the CANONICAL id from here on: this is the non-subscription, pay-per-token
 * lane, billed per request against `dailyCapUsd`, outside the Claude/Codex subscriptions — see the
 * `capabilities.cash` block of the mounts file that {@link loadMounts} (src/lib/mounts.ts) reads for
 * the written admission rule. The path itself is deliberately NOT re-spelled here: mounts.ts resolves
 * it, and a second src file naming the house layout inline is exactly what test/repo-layout.ts's
 * W1-T2922 ratchet counts.
 * "openweight" is kept as a DEPRECATED ALIAS ONLY: an already-deployed host's `~/.config/remudero/config.json`
 * (never committed to git) may still carry the old spelling, and a rename that refuses it takes the fleet
 * down at the next boot. {@link canonicalWorkerProviderId} is the ONE read-boundary function that maps it
 * to "cash" — REMOVE "openweight" from this list once no live host config carries it any longer. */
export const WORKER_PROVIDER_IDS = ["claude", "codex", "cash", "openweight"] as const;
export type WorkerProviderId = (typeof WORKER_PROVIDER_IDS)[number];

/** Deprecated provider-id spellings mapped to their canonical replacement (W1-T3607). Read ONLY by
 *  {@link canonicalWorkerProviderId} — never compared against directly, so the alias set has exactly one
 *  place to grow or shrink. */
export const WORKER_PROVIDER_ID_ALIASES: Readonly<Record<string, WorkerProviderId>> = {
  openweight: "cash",
};

/**
 * The ONE function that maps a raw provider-id spelling (however it was written in a config file, a
 * mounts.yaml `provider:` row, or a caller's `mountProvider` argument) to the canonical id everything
 * downstream must compare against. Never sprinkle `|| "openweight"` at a call site — normalise here,
 * once, at the read boundary (W1-T3607 design). An id absent from {@link WORKER_PROVIDER_ID_ALIASES}
 * passes through unchanged (it is already canonical, or it is invalid and some other check will refuse it).
 */
export function canonicalWorkerProviderId(id: string): string {
  return WORKER_PROVIDER_ID_ALIASES[id] ?? id;
}

/** Every provider id but `provider` itself, under any spelling: what a caller that pins one provider excludes. */
export function otherWorkerProviders(provider: string): WorkerProviderId[] {
  return WORKER_PROVIDER_IDS.filter((id) => canonicalWorkerProviderId(id) !== canonicalWorkerProviderId(provider));
}

/** One operator approval for a human-gated model id. Lives only in the host's config.json. */
export interface ModelApproval {
  model: string;
  approvedBy: string;
  approvedAt: string;
  expiresAt?: string;
}

/** W1-T10837: one entry of `workerProviders.cashDeploymentEndpoints` — see that field's own doc. */
export interface CashDeploymentEndpoint {
  endpoint: string;
  keyEnv: string;
}

/** Configuration owns this data-only contract; it must not import an effect consumer. */
export interface SelectedModeSettings {
  mode: "shadow";
  instanceName?: string;
  registryPath?: string;
  contractVersion?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface Config {
  contributorAdmission?: import("./contributor-admission.js").AdmissionSettings;
  selectedRegistryMode?: SelectedModeSettings;
  inboxGardenerMode?: "off" | "shadow" | "act";
  /** The inbox draft's depends_on index: "full" lists every open task (default), "topk" a per-proposal shortlist. */
  inboxDraftIndex?: "full" | "topk";
  /** The depends_on shortlist's scored rows (a positive integer); absent is 200. Recall rows measure it in both modes. */
  inboxDraftTopK?: number;
  claudeBin: string;
  root: string;
  diskArtifactScanRoots?: string[];
  installRoot?: string;
  zdotdir?: string;
  workerShell?: string;
  workerHomeRoot?: string;
  softBudgetThresholdUsd?: number;
  workerModel?: string;
  architectModel?: string;
  /** Operator approvals for human-gated model families (Astra, Fable). See src/lib/model-gate.ts. */
  modelApprovals?: ModelApproval[];
  accessTeamDomain?: string;
  accessAudience?: string;
  notifyRecipient?: string;
  /** Human GitHub principals authorized to answer escalations. When absent, authority falls to the repository owner or a repository admin. */
  operatorGithubLogins?: string[];
  overflow?: "none" | "api_key";
  /** the cash (Azure) spend ceiling for one UTC day. A PLAIN NUMBER is the whole cap, as
   *  before. A PAIR raises it only on a day the subscriptions are tapped out:
   *
   *      dailyCapUsd: { normal: 10, squeezed: 25 }
   *
   *  `normal` governs routine mount-affinity cash work; `squeezed` governs a request that only
   *  reached cash because the capacity auction found NO subscription with readable headroom (the
   *  W1-T3692 fallback). It is a CEILING on the day's committed total either way -- never a budget
   *  the fleet is encouraged to spend. */
  dailyCapUsd?: number | { normal: number; squeezed: number } | null;
  fixStrikeCap?: number;
  consoleUrl?: string;
  consoleAppUrl?: string;
  /** `rmd board`'s default repository set (W1-T3685) — `owner/repo` strings, read when no
   *  `--repo` flag is given. A fourth repository needs an edit HERE, never a `pr-board.ts` code
   *  change: this is the one field that makes "configuration, never a hardcoded list" true for
   *  the survey's default. Absent ⇒ the CLI's own three-repository fallback (run-task.ts). */
  fleetRepos?: string[];
  /** W1-T15816: the repo's declared preview surface; see src/lib/review-visual-evidence.ts. Absent: no screenshots. */
  previewSurface?: {
    command: string[];
    url: string;
    routes: Array<{ route: string; paths: string[] }>;
    startTimeoutMs?: number;
  };
  serve?: {
    host?: string;
    port?: number;
    identityCapability?: string;
    trustedProxy?: string;
    /** W1-T4244: the console operator's Clerk session identity. Absent: the provider is off. */
    operatorIdentity?: {
      issuer: string;
      jwksUrl?: string;
      allowedOrigins: string[];
      operatorUserIds: string[];
      stepUpWindowMinutes?: number;
      requireStepUp?: boolean;
    };
      /** Explicit issuer trust binding for the opt-in new-path approval protocol. Absent disables issuer routes and lookup I/O. */
      newPathApprovalIssuer?: {
        origin: string;
        issuerId: string;
        epoch: number;
        policy: string;
        repository: string;
        instance: string;
        audience: string;
      };
  };
  relay?: { url?: string; token?: string };
  headroom?: { enabled?: boolean };
  /** Explicit private host-local READY store, captured at startup; absent keeps reservation admission disabled. */
  heavyReadyDirectory?: string;
  workerProviders?: {
    enabled?: WorkerProviderId[];
    /** Operator consent for OUTBOUND WEB ACCESS on behalf of cash workers (W1-T3558). Default false,
     * and deliberately separate from enabling the cash provider: enabling a provider authorises
     * spending on inference, this authorises fetching arbitrary public pages on a worker's
     * instruction. The search credential is environment-only, never a config field. */
    cashWebSearch?: boolean;
    reservePercent?: number;
    capacityCacheMs?: number;
    codexBin?: string;
    codexHome?: string;
    codexModel?: string;
    codexModels?: {
      economy?: string[];
      balanced?: string[];
      frontier?: string[];
    };
    /** Azure OpenAI-compatible endpoint for the bounded cash (non-subscription) adapter. The API key is
     * intentionally environment-only and is never a config field.
     * W1-T3607: canonical field — read before the deprecated {@link openweightEndpoint} alias. */
    cashEndpoint?: string;
    /** W1-T10837: a deployment id named here is sent to its OWN endpoint with the key read from its
     *  OWN `keyEnv`, instead of {@link cashEndpoint} (then {@link openweightEndpoint}) and
     *  {@link DEFAULT_CASH_KEY_ENV}. A deployment this map does not name is byte-identical to a host
     *  with no map at all. Every reader resolves a deployment's target through
     *  {@link cashDeploymentTarget} (or its endpoint-only sibling {@link cashDeploymentEndpoint}),
     *  never a second inline `cashEndpoint ?? openweightEndpoint` read. Refused at config load
     *  (`validateConfigShape`) when a `keyEnv` is outside the cash-key shape or an `endpoint` is not
     *  an https Azure Cognitive Services / Azure OpenAI URL (design iii) — a config-named env var is
     *  a way to send ANY daemon secret to a URL, so this is checked before the map is ever trusted. */
    cashDeploymentEndpoints?: Record<string, CashDeploymentEndpoint>;
    /** Host-shared, pre-migrated cash allowance JSON. All cash instances must use the same path. */
    fleetCashAllowancePath?: string;
    /** DEPRECATED (W1-T3607): the pre-rename spelling of {@link cashEndpoint}, read as a fallback so an
     *  already-deployed host's config.json need not be hand-edited the moment this ships. Remove once no
     *  live host config carries it. */
    openweightEndpoint?: string;
    /** W1-T3692: when the capacity auction finds NO subscription with usable headroom, dispatch
     *  normally blocks. With this true, an eligible lane falls back to the cash provider instead of
     *  stalling. DEFAULT FALSE and deliberately so: it spends real money, so it must be an
     *  operator decision and must never arrive by upgrade. Bounded by `dailyCapUsd`, which the
     *  cash adapter already refuses to run without. */
    cashFallbackWhenBlocked?: boolean;
    /** Hand the implement lane's git effects to the HARNESS on EVERY provider, not only where the
     * worker has no shell (W1-T3696). Default false. Turning it on is what makes a Claude implement
     * run DIVERTIBLE: its prompt then already says the harness commits, so a blocked auction may
     * retry it on the shell-less cash surface without the prompt and the tools disagreeing. It is
     * also the security direction W1-T3572 asked for — forge authority leaves every worker, not
     * only the cheap ones. */
    harnessCommitsImplement?: boolean;
    /** W1-T3727: the same opt-in for the CI-log fix rung. Its caller already pushes through
     *  `deps.push`; only the commit was the worker's, so handing that to the harness makes the
     *  rung divertible to cash — which is what a squeeze needs most, since a red pull request is
     *  exactly what cannot be repaired while every subscription is exhausted. */
    harnessCommitsFix?: boolean;
    /** The cash-simple trial's policy (operator ruling 2026-09-24); see src/lib/cash-trial.ts for each default. */
    cashTrial?: {
      enabled?: boolean;
      sharePercent?: number;
      budgetShareOfDailyCap?: number;
      minSample?: number;
      minRelativeSuccess?: number;
      windowDays?: number;
      models?: string[];
    };
    /** The Luna build canary's policy (W1-T14549); see src/lib/luna-build-canary.ts for each default. */
    lunaBuildCanary?: {
      enabled?: boolean;
      sharePercent?: number;
      minSample?: number;
      minRelativeSuccess?: number;
      windowDays?: number;
    };
    /** The Kimi build canary's policy (W1-T15859); see src/lib/kimi-build-canary.ts for each default. */
    kimiBuildCanary?: {
      enabled?: boolean;
      sharePercent?: number;
      minSample?: number;
      minRelativeSuccess?: number;
      windowDays?: number;
    };
  };
  learningsHomes?: { userOverall?: string; global?: string };
}

type ScalarKind = "string" | "number" | "boolean";

type ValueSchema =
  | { kind: ScalarKind }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "nullable"; value: ValueSchema }
  | { kind: "array"; element: ValueSchema }
  | { kind: "object"; fields: readonly ConfigFieldSchema[] }
  /** W1-T10837: an arbitrary-keyed map (`Record<string, V>`), unlike `"object"`'s fixed field list —
   *  every key is validated against the SAME `value` shape, so `cashDeploymentEndpoints`'s
   *  deployment ids need no closed enum. */
  | { kind: "record"; value: ValueSchema }
  /** The daily cash cap: null, a number, or the pair { normal, squeezed } (W1-T12186). */
  | { kind: "dailyCap" };

export interface ConfigFieldSchema {
  name: string;
  type: string;
  optional: boolean;
  default: unknown;
  source: string;
  description: string;
  shape: ValueSchema;
}

export interface ConfigShapeIssue {
  path: string;
  message: string;
}

export class ConfigShapeError extends Error {
  constructor(
    public readonly source: string,
    public readonly issues: readonly ConfigShapeIssue[],
  ) {
    super(`invalid config shape in ${source}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
    this.name = "ConfigShapeError";
  }
}

const stringShape: ValueSchema = { kind: "string" };
const numberShape: ValueSchema = { kind: "number" };
const booleanShape: ValueSchema = { kind: "boolean" };

const stringArrayShape: ValueSchema = { kind: "array", element: stringShape };

const codexModelsShape: ValueSchema = {
  kind: "object",
  fields: [
    configField("economy", "string[]", true, undefined, "config.json", "Codex model preferences for economy-tier work.", stringArrayShape),
    configField("balanced", "string[]", true, undefined, "config.json", "Codex model preferences for balanced-tier work.", stringArrayShape),
    configField("frontier", "string[]", true, undefined, "config.json", "Codex model preferences for frontier-tier work.", stringArrayShape),
  ],
};

const workerProvidersShape: ValueSchema = {
  kind: "object",
  fields: [
    configField(
      "enabled",
      '"claude" | "codex" | "cash" | "openweight"[]',
      true,
      ["claude"],
      "config.json",
      'Worker backends the dispatcher may use. "openweight" is a deprecated alias for "cash" (W1-T3607).',
      stringArrayShape,
    ),
    configField("reservePercent", "number", true, 5, "config.json", "Provider capacity held in reserve.", numberShape),
    configField("cashWebSearch", "boolean", true, false, "config.json", "Consent for daemon-brokered web search on behalf of cash workers.", booleanShape),
    configField("capacityCacheMs", "number", true, 60_000, "config.json", "Provider capacity cache lifetime.", numberShape),
    configField("codexBin", "string", true, undefined, "config.json", "Absolute Codex CLI path.", stringShape),
    configField("codexHome", "string", true, undefined, "config.json", "Codex state/auth home.", stringShape),
    configField("codexModel", "string", true, undefined, "config.json", "Hard Codex model override.", stringShape),
    configField("codexModels", "object", true, undefined, "config.json", "Codex model preferences per mount tier.", codexModelsShape),
    configField("cashEndpoint", "string", true, undefined, "config.json", "Azure OpenAI-compatible endpoint for the cash (non-subscription) worker adapter.", stringShape),
    configField(
      "cashDeploymentEndpoints",
      "Record<string, { endpoint: string; keyEnv: string }>",
      true,
      undefined,
      "config.json",
      "W1-T10837: per-deployment {endpoint, keyEnv} overrides, for a deployment on a second Azure account. Absent for a deployment keeps cashEndpoint/openweightEndpoint and RMD_OPENWEIGHT_API_KEY.",
      {
        kind: "record",
        value: {
          kind: "object",
          fields: [
            configField("endpoint", "string", false, undefined, "config.json", "This deployment's own Azure endpoint.", stringShape),
            configField("keyEnv", "string", false, undefined, "config.json", "The env var carrying this deployment's own API key.", stringShape),
          ],
        },
      },
    ),
    configField("fleetCashAllowancePath", "string", true, undefined, "config.json", "Absolute path to the pre-migrated, host-shared cash allowance JSON used by every cash daemon.", stringShape),
    configField(
      "harnessCommitsImplement",
      "boolean",
      true,
      false,
      "config.json",
      "Harness owns implement's git effects on every provider, which is what makes the lane divertible to cash (W1-T3696).",
      booleanShape,
    ),
    configField(
      "harnessCommitsFix",
      "boolean",
      true,
      false,
      "config.json",
      "Harness owns the CI-log fix rung's commit, which is what makes that lane divertible to cash (W1-T3727).",
      booleanShape,
    ),
    configField("cashTrial", "object", true, undefined, "config.json", "Cash-simple trial policy; defaults in src/lib/cash-trial.ts (ruling 2026-09-24).", {
      kind: "object",
      fields: [
        configField("enabled", "boolean", true, true, "config.json", "Run the trial at all.", booleanShape),
        configField("sharePercent", "number", true, 50, "config.json", "Share of eligible tasks put on cash.", numberShape),
        configField("budgetShareOfDailyCap", "number", true, 0.1, "config.json", "Fraction of dailyCapUsd the trial may spend per day.", numberShape),
        configField("minSample", "number", true, 20, "config.json", "Runs per arm before a relative verdict.", numberShape),
        configField("minRelativeSuccess", "number", true, 0.8, "config.json", "Stop below this fraction of the control's PR rate.", numberShape),
        configField("windowDays", "number", true, 7, "config.json", "Rolling evidence window; a stop expires with it.", numberShape),
        configField("models", "string[]", true, ["gpt-oss-120b"], "config.json", "Cash deployments the trial may use.", stringArrayShape),
      ],
    }),
    configField("lunaBuildCanary", "object", true, undefined, "config.json", "Luna build canary policy; defaults in src/lib/luna-build-canary.ts (W1-T14549).", {
      kind: "object",
      fields: [
        configField("enabled", "boolean", true, true, "config.json", "Run the canary at all.", booleanShape),
        configField("sharePercent", "number", true, 25, "config.json", "Share of risk:low src builds whose first attempt starts on Luna.", numberShape),
        configField("minSample", "number", true, 20, "config.json", "Runs per arm before a relative verdict.", numberShape),
        configField("minRelativeSuccess", "number", true, 0.8, "config.json", "Hold below this fraction of the control's first-attempt PR rate.", numberShape),
        configField("windowDays", "number", true, 7, "config.json", "Rolling evidence window; a hold expires with it.", numberShape),
      ],
    }),
    configField("kimiBuildCanary", "object", true, undefined, "config.json", "Kimi build canary policy; defaults in src/lib/kimi-build-canary.ts (W1-T15859).", {
      kind: "object",
      fields: [
        configField("enabled", "boolean", true, true, "config.json", "Run the canary at all.", booleanShape),
        configField("sharePercent", "number", true, 25, "config.json", "Share of risk:low src builds whose first attempt starts on Kimi.", numberShape),
        configField("minSample", "number", true, 20, "config.json", "Runs per arm before a relative verdict.", numberShape),
        configField("minRelativeSuccess", "number", true, 0.8, "config.json", "Hold below this fraction of the control's first-attempt PR rate.", numberShape),
        configField("windowDays", "number", true, 7, "config.json", "Rolling evidence window; a hold expires with it.", numberShape),
      ],
    }),
    configField(
      "cashFallbackWhenBlocked",
      "boolean",
      true,
      false,
      "config.json",
      "Fall back to the cash provider when no subscription has readable headroom, instead of blocking dispatch (W1-T3692).",
      booleanShape,
    ),
    configField(
      "openweightEndpoint",
      "string",
      true,
      undefined,
      "config.json",
      "DEPRECATED (W1-T3607): alias for cashEndpoint, read as a fallback for an already-deployed host config.",
      stringShape,
    ),
  ],
};

const previewSurfaceShape: ValueSchema = {
  kind: "object",
  fields: [
    configField("command", "string[]", false, undefined, "config.json", "argv that serves the checkout it runs in; never a shell string.", stringArrayShape),
    configField("url", "string", false, undefined, "config.json", "Origin the served checkout answers on, e.g. http://127.0.0.1:4173.", stringShape),
    configField("routes", "{ route: string; paths: string[] }[]", false, undefined, "config.json", "Routes and the repo paths whose change can alter each.", {
      kind: "array",
      element: {
        kind: "object",
        fields: [
          configField("route", "string", false, undefined, "config.json", "A route starting with /.", stringShape),
          configField("paths", "string[]", false, undefined, "config.json", "Path prefixes (trailing / or *) or exact repo paths.", stringArrayShape),
        ],
      },
    }),
    configField("startTimeoutMs", "number", true, 60_000, "config.json", "How long to wait for the served checkout to answer.", numberShape),
  ],
};

/** W1-T15816: the optional root `previewSurface` field — how to serve this repo's rendered surface (command argv,
 *  listening url, routes with the repo paths that alter each). When declared, the harness captures base and head
 *  screenshots at 390 and 1440 for each route a pull request touches and hands them to the reviewer as evidence only.
 *  Accepted by {@link validateConfigShape} beside {@link CONFIG_SCHEMA}, which keeps its pinned host-config field
 *  census; it is a per-repo review declaration, not a host setting. */
export const PREVIEW_SURFACE_FIELD: ConfigFieldSchema = configField(
  "previewSurface", "PreviewSurface", true, undefined, "config.json",
  "How to serve this repo's rendered surface for harness-captured review screenshots.", previewSurfaceShape,
);

export const CONFIG_SCHEMA: readonly ConfigFieldSchema[] = [
  configField("inboxDraftIndex", '"full" | "topk"', true, "topk", "config.json", "The inbox draft prompt's depends_on index: full lists every open task; topk (the default) lists the tasks the proposal names, the inboxDraftTopK (default 200) open tasks that score highest against it, and every open task one of those depends on (src/lib/depends-on-candidates.ts), and tells the worker to grep the whole plan, tasks.yaml and its shard directory, for any other. Both modes log inbox.draft_shortlist_recall for each lint-clean draft.", { kind: "enum", values: ["full", "topk"] }),
  configField("inboxDraftTopK", "number", true, 200, "config.json", "A positive integer: how many top-scoring open tasks the inbox draft's depends_on shortlist keeps before its one-hop expansion; under inboxDraftIndex full it sets only the k that inbox.draft_shortlist_recall measures.", numberShape),
  configField("inboxGardenerMode", '"off" | "shadow" | "act"', true, undefined, "config.json", "Durable host setting for the bounded Inbox gardener (W1-T13258): shadow revalidates only, act retires source-proven asks reversibly; a valid RMD_INBOX_GARDENER_MODE wins. Activation still needs operator authority (W1-T9284).", { kind: "enum", values: ["off", "shadow", "act"] }),
  configField("selectedRegistryMode", "SelectedModeSettings", true, undefined, "config.json", "Opt-in SHADOW mode evidence only; never selected authority or publication permission.", {
    kind: "object", fields: [
      configField("mode", '"shadow"', false, undefined, "config.json", "Observation only.", { kind: "enum", values: ["shadow"] }),
      configField("instanceName", "string", true, undefined, "config.json", "Explicit instance identity, not a default selection.", stringShape),
      configField("registryPath", "string", true, undefined, "config.json", "Explicit selected source, never a private publication grant.", stringShape),
      configField("contractVersion", "number", true, undefined, "config.json", "Selected reader contract version.", numberShape),
      configField("maxBytes", "number", true, undefined, "config.json", "Selected reader allocation ceiling.", numberShape),
      configField("timeoutMs", "number", true, undefined, "config.json", "Bounded asynchronous selected read.", numberShape),
    ],
  }),
  configField("contributorAdmission", "AdmissionSettings", true, undefined, "config.json", "Opt-in shadow contributor evaluation; no enforcement or production identity defaults.", {
    kind: "object", fields: [
      configField("mode", '"shadow"', false, undefined, "config.json", "Observation only.", { kind: "enum", values: ["shadow"] }),
      configField("disposition", '"shadow"', true, undefined, "config.json", "Opt-in durable shadow disposition; no remote writes.", { kind: "enum", values: ["shadow"] }),
      configField("repositoryId", "number", false, undefined, "config.json", "Authenticated target repository id.", numberShape),
      configField("policy", "AdmissionPolicy", false, undefined, "config.json", "Explicit numeric identity policy.", { kind: "object", fields: [
        configField("version", "string", false, undefined, "config.json", "Policy revision.", stringShape),
        configField("ownerIds", "number[]", false, undefined, "config.json", "Owner user ids.", { kind: "array", element: numberShape }),
        configField("organizationIds", "number[]", false, undefined, "config.json", "Admitted organization ids, not operator grants.", { kind: "array", element: numberShape }),
        configField("maxEvidenceAgeMs", "number", false, undefined, "config.json", "Evidence freshness ceiling.", numberShape),
        configField("services", "ServiceGrant[]", false, undefined, "config.json", "Action-scoped bot ids.", { kind: "array", element: { kind: "object", fields: [
          configField("id", "number", false, undefined, "config.json", "Bot id.", numberShape),
          configField("actions", "AdmissionAction[]", false, undefined, "config.json", "Scoped actions.", { kind: "array", element: { kind: "enum", values: ["review", "repair", "auto-merge", "feedback", "disposition"] } }),
        ] } }),
      ] }),
      configField("organizations", "OrganizationNamespace[]", false, undefined, "config.json", "REST namespaces verified against numeric organization ids.", { kind: "array", element: { kind: "object", fields: [
        configField("id", "number", false, undefined, "config.json", "Organization id.", numberShape),
        configField("login", "string", false, undefined, "config.json", "REST organization namespace, never authority alone.", stringShape),
      ] } }),
    ],
  }),
  configField("claudeBin", "string", false, undefined, "config.json", "Absolute path to the real Claude CLI binary.", stringShape),
  configField("root", "string", false, undefined, "config.json", "Workspace root.", stringShape),
  configField("diskArtifactScanRoots", "string[]", true, "<root>/..", "config.json", "Artifact scan roots, each checked for its own filesystem's free space.", stringArrayShape),
  configField("installRoot", "string", true, "<root>/daemon-install", "config.json", "Daemon git checkout root.", stringShape),
  configField("zdotdir", "string", true, "<root>/../.config/remudero/zdotdir", "config.json", "Worker shell ZDOTDIR.", stringShape),
  configField("workerShell", "string", true, "/bin/bash", "config.json", "Worker Bash-tool shell.", stringShape),
  configField("workerHomeRoot", "string", true, "<root>/worker-home", "config.json", "Scratch HOME root for workers.", stringShape),
  configField("softBudgetThresholdUsd", "number", true, 25, "config.json", "Soft notional budget warning threshold.", numberShape),
  configField("workerModel", "string", true, "sonnet", "config.json", "Worker model selector.", stringShape),
  configField("architectModel", "string", true, "opus", "config.json", "Architect model fallback.", stringShape),
  configField("modelApprovals", "ModelApproval[]", true, undefined, "config.json", "Operator approvals for human-gated models (Astra, Fable).", {
    kind: "array",
    element: {
      kind: "object",
      fields: [
        configField("model", "string", false, undefined, "config.json", "Exact approved model id.", stringShape),
        configField("approvedBy", "string", false, undefined, "config.json", "Who approved it.", stringShape),
        configField("approvedAt", "string", false, undefined, "config.json", "When it was approved (ISO time).", stringShape),
        configField("expiresAt", "string", true, undefined, "config.json", "When the approval lapses (ISO time).", stringShape),
      ],
    },
  }),
  configField("accessTeamDomain", "string", true, undefined, "config.json", "Cloudflare Access team domain.", stringShape),
  configField("accessAudience", "string", true, undefined, "config.json", "Cloudflare Access audience tag.", stringShape),
  configField("notifyRecipient", "string", true, "craigoley@gmail.com", "config.json", "Escalation notification recipient.", stringShape),
  configField("operatorGithubLogins", "string[]", true, undefined, "config.json", "Human GitHub logins allowed to answer escalations. When absent, authority falls to the repository owner or a repository admin.", stringArrayShape),
  configField("overflow", '"none" | "api_key"', true, "none", "config.json", "Metered overflow billing mode.", {
    kind: "enum",
    values: ["none", "api_key"],
  }),
  configField(
    "dailyCapUsd",
    "number | { normal: number; squeezed: number } | null",
    true,
    undefined,
    "config.json",
    "Hard daily cap for cash and API-mode billing: one number, or a pair for a normal day and a squeeze day.",
    { kind: "dailyCap" },
  ),
  configField("fixStrikeCap", "number", true, 2, "config.json", "Blocked-review fix rung strike cap.", numberShape),
  configField("consoleUrl", "string", true, "http://localhost:4317", "config.json", "Control gateway base URL (rmd serve): the host signed answer links resolve against.", stringShape),
  configField("consoleAppUrl", "string", true, "https://app.remudero.com", "config.json", "Operator console (app.remudero.com) base URL for task deep links.", stringShape),
  configField(
    "fleetRepos",
    "string[]",
    true,
    ["craigoley/remudero", "craigoley/remudero-site", "craigoley/remudero-console"],
    "config.json",
    "rmd board's default repository set, as owner/repo strings.",
    stringArrayShape,
  ),
  configField("serve", "object", true, undefined, "config.json", "Operator console bind and identity settings.", {
    kind: "object",
    fields: [
      configField("host", "string", true, undefined, "config.json", "Console bind host list.", stringShape),
      configField("port", "number", true, undefined, "config.json", "Console bind port.", numberShape),
      configField("identityCapability", "string", true, undefined, "config.json", "Tailnet identity capability.", stringShape),
      configField("trustedProxy", "string", true, undefined, "config.json", "Trusted identity proxy kind.", stringShape),
      configField("operatorIdentity", "object", true, undefined, "config.json", "Console operator Clerk session identity (W1-T4244).", {
        kind: "object",
        fields: [
          configField("issuer", "string", false, undefined, "config.json", "Clerk issuer, matched exactly against iss.", stringShape),
          configField("jwksUrl", "string", true, "<issuer>/.well-known/jwks.json", "config.json", "Clerk public key set URL.", stringShape),
          configField("allowedOrigins", "string[]", false, undefined, "config.json", "Console origins accepted in azp.", stringArrayShape),
          configField("operatorUserIds", "string[]", false, undefined, "config.json", "Clerk user ids allowed to act.", stringArrayShape),
          configField("stepUpWindowMinutes", "number", true, 10, "config.json", "Minutes a verified factor keeps high tier.", numberShape),
          configField("requireStepUp", "boolean", true, false, "config.json", "When true, high tier needs a recent verified factor; off, sign-in is the only gate.", booleanShape),
        ],
      }),
      configField("newPathApprovalIssuer", "object", true, undefined, "config.json", "Explicit issuer trust binding for opt-in new-path approval (W1-T10331).", {
        kind: "object",
        fields: [
          configField("origin", "string", false, undefined, "config.json", "Issuer HTTPS origin; never derived from consoleUrl or task data.", stringShape),
          configField("issuerId", "string", false, undefined, "config.json", "Stable identity of the trusted issuer implementation.", stringShape),
          configField("epoch", "number", false, undefined, "config.json", "Current issuer epoch; changing it invalidates existing approvals.", numberShape),
          configField("policy", "string", false, undefined, "config.json", "Current versioned issuer policy identifier.", stringShape),
          configField("repository", "string", false, undefined, "config.json", "Exact repository served by this issuer.", stringShape),
          configField("instance", "string", false, undefined, "config.json", "Exact daemon instance served by this issuer.", stringShape),
          configField("audience", "string", false, undefined, "config.json", "Exact issuer response audience.", stringShape),
        ],
      }),
    ],
  }),
  configField("relay", "object", true, undefined, "config.json", "Outbound relay connection settings.", {
    kind: "object",
    fields: [
      configField("url", "string", true, undefined, "config.json", "Relay server URL.", stringShape),
      configField("token", "string", true, undefined, "config.json", "Relay enrollment token.", stringShape),
    ],
  }),
  configField("headroom", "object", true, { enabled: true }, "config.json", "Headroom governor settings.", {
    kind: "object",
    fields: [configField("enabled", "boolean", true, true, "config.json", "Whether headroom dispatch gating is enabled.", booleanShape)],
  }),
  configField("heavyReadyDirectory", "string", true, undefined, "config.json", "Explicit private local heavy READY directory. Startup-only; governs NEW implement admissions, never active work, reviews or serving.", stringShape),
  configField("workerProviders", "object", true, { enabled: ["claude"] }, "config.json", "Worker provider routing settings.", workerProvidersShape),
  configField("learningsHomes", "object", true, undefined, "config.json", "Shared-knowledge home overrides.", {
    kind: "object",
    fields: [
      configField("userOverall", "string", true, undefined, "config.json", "User-overall learnings home.", stringShape),
      configField("global", "string", true, undefined, "config.json", "Global learnings artifact home.", stringShape),
    ],
  }),
];

export interface EnvRegistryEntry {
  name: string;
  purpose: string;
  readBy: readonly string[];
}

export const ENV_REGISTRY: readonly EnvRegistryEntry[] = [
  envEntry("RMD_DEPENDENCY_SEED_ROOT", "Account-owned dependency generation store on the checkout filesystem. Existing installs are preserved and reference-aware reclamation has a six-hour minimum.", ["src/lib/dependency-seeds.ts"]),
  envEntry("RMD_HEAVY_READY_DIR", "Override for config.heavyReadyDirectory. Both unset disable NEW-implement reservation admission; a configured unreadable private local store defers only NEW builds.", ["src/lib/config.ts"]),
  envEntry("RMD_HEAVY_READY_DEADLINE_SERVICE", "Default OFF. Exact 1 separately enables the independent READY deadline worker at natural startup, with an explicit private READY directory. Unavailable service refuses only NEW builds; no eval dispatch or runtime activation authority.", ["src/lib/heavy-ready-startup.ts"]),
  envEntry("REMUDERO_CLAUDE_BIN", "Overrides the Claude binary path for worker spawn tests and diagnostics.", ["src/lib/worker.ts"]),
  envEntry("RMD_CLAUDE_TRANSCRIPT_WRITER", "Overrides the managed Claude launch path with the enrolled transcript writer wrapper.", ["src/lib/worker.ts"]),
  envEntry("RMD_CLAUDE_TRANSCRIPT_EXECUTABLE", "Passes the resolved Claude binary to the enrolled transcript writer wrapper.", ["deploy/rmd-claude-transcript-writer.sh"]),
  envEntry("REMUDERO_DAEMON_PID", "The daemon main process's pid, inherited by its children so they can read the daemon's memory growth.", ["src/lib/ledger.ts", "src/lib/host-memory-shadow.ts"]),
  envEntry("REMUDERO_DAEMON_PROCESS", "Marks this process as the daemon actor for ledger attribution.", ["src/lib/ledger.ts"]),
  envEntry("REMUDERO_GARDENER_ORIGIN", "Bounded parent-pass correlation for garden descendants; not authorization, pricing, or outcome evidence.", ["src/lib/worker-containment.ts", "src/lib/garden-registry.ts"]),
  envEntry("REMUDERO_GARDEN_CPU_FD", "Names the descriptor a garden child reports its pass's CPU on; the child removes it before spawning anything.", ["src/lib/garden-child-cpu.ts", "src/lib/garden-registry.ts"]),
  envEntry("REMUDERO_DAILY_COST_CEILING_SHARE_USD", "Sets this instance's share of the daily cost ceiling.", ["src/lib/policy.ts", "src/run-task.ts"]),
  envEntry("REMUDERO_INSTANCE_LABEL", "Labels the instance associated with a configured daily cost ceiling share.", ["src/lib/policy.ts"]),
  envEntry("REMUDERO_PROCESS_ACTOR", "Identifies daemon, service, or host automation processes for ledger attribution and replay containment.", ["src/lib/ledger.ts", "src/lib/replay-harness.ts"]),
  envEntry("REMUDERO_REVIEWER_LOGIN", "Names the reviewer identity trusted for review ownership checks.", ["src/lib/review.ts"]),
  envEntry("REMUDERO_REVIEWER_TOKEN", "Supplies the reviewer token used for review-side GitHub calls.", ["src/lib/review.ts"]),
  envEntry("REMUDERO_RUN_ID", "Carries run attribution into worker process trees.", ["src/lib/worker-containment.ts", "src/lib/ledger.ts"]),
  envEntry("REMUDERO_SESSION_ID", "Identifies the session owning a fleet pause request.", ["src/lib/fleet-control.ts"]),
  envEntry("REMUDERO_TASK_ID", "Carries task attribution into worker process trees.", ["src/lib/worker-containment.ts"]),
  envEntry("REMUDERO_WORKER_SCOPE", "Carries worker scope attribution into process trees.", ["src/lib/worker-containment.ts", "src/lib/ledger.ts"]),
  envEntry("RMD_AUTHOR_CENSUS_ANSWERED", "Set only by the author preflight for its static stage: the HEAD sha and outcome its census-precheck step answered, so the fast gate does not run that census again.", ["src/lib/ci-parity.ts"]),
  envEntry("RMD_LEDGER_STEP_FACTS", "Set only by harness code on its own runs of scripts/census-precheck.mjs: the file, in an engine tree, that holds what each of main's sources says to the write-only ledger step count, or empty for none.", ["src/lib/ledger-step-facts.ts"]),
  envEntry("RMD_CENSUS_COUNTS_LOG", "Set only by the fast gate's census-precheck leaf under rmd preflight --step-log: the step log census-precheck appends its counts verdict to, so a gate killed later still records it.", ["src/lib/ci-parity.ts"]),
  envEntry("RMD_ACCOUNT_FILE_PATH", "Points serve account-usage reads at the operator's account file copy.", ["src/lib/serve.ts"]),
  envEntry("RMD_ALLOW_LIVE_SPAWN", "Opt-in guard for live worker spawn boundaries.", ["src/lib/spawn-guard.ts"]),
  envEntry("RMD_ALLOW_LIVE_WRITES", "Opt-in guard for live write boundaries under tests.", ["src/lib/live-write-guard.ts", "src/run-task.ts"]),
  envEntry("RMD_SCRATCH_ROOT", "The host scratch root; the local coverage gate puts its scratch there, ahead of a TMPDIR on another volume, when it has the 20 GiB reserve; default /mnt/scratch when it is a mount.", ["src/lib/ci-parity.ts"]),
  envEntry("RMD_SHARED_PAUSE_CACHE_DIR", "The directory holding the host-shared pause-ref verdict, one file per origin url, so every process on the host shares one read per refresh (W1-T15526); default a per-user directory under the temp dir, and none under the test runner.", ["src/lib/fleet-control.ts"]),
  envEntry("RMD_REVIEW_ADMITTED_AT_MS", "Internal: when the sweep admitted the review a fresh-tree `rmd review` runs, so its proofs stop waiting for a test slot before that review's ceiling (W1-T16175); read once and deleted.", ["src/lib/review.ts"]),
  envEntry("RMD_REVIEW_STARTED_AT_MS", "Internal: when the run child that starts a fresh-tree `rmd review` began, so its proofs count their time from there; its wait for memory came before (W1-T18375); read once and deleted.", ["src/lib/review.ts"]),
  envEntry("RMD_TEST_SLOT_PARENT","Internal live parent test-slot claim for nested static descendants; directory, nonce, PID, kernel start and ancestry are verified before borrowing admission.", ["src/lib/test-slot.ts"]),
  envEntry("RMD_TEST_SLOT_DIR", "The directory holding the host-wide test-run slots, shared by every container and the host; default /mnt/scratch/rmd/test-slots on the host, else /tmp/rmd-test-slots.", ["src/lib/test-slot.ts"]),
  envEntry("RMD_STATIC_RECORD_NAME", "Internal name chosen by the static-record launcher for its direct child. The writer consumes it once at admission.", ["src/lib/static-record-launch.ts"]),
  envEntry("RMD_TEST_SLOTS", "How many test-suite runs may hold a host-wide slot at once; default one per four cores.", ["src/lib/test-slot.ts"]),
  envEntry("RMD_TEST_LIVE_DENY_ROOT", "Test-only operator root that ledger writes must never reach; propagated to children.", ["src/lib/live-write-guard.ts", "src/lib/env.ts"]),
  envEntry("RMD_BOOT_CHECKOUT_BLOCKED", "Set by deploy/entrypoint.sh on a STALE BOOT to the target sha its checkout could not reach; the daemon does not freshness-restart toward it (W1-T9631).", ["src/lib/daemon.ts"]),
  envEntry("RMD_MAIN_ENTRY", "Records the selected entry as `<bundle|tsx>:<reason>`. bin/rmd sets it for daemon and review and for bundled launches of approve, reframe, host-alert, live-edits, progress-watchdog, and deploy-run. deploy/serve-container.sh sets it for the serve supervisor. The daemon records it in daemon.entry.selected and removes it from its environment.", ["src/lib/main-entry.ts", "src/lib/serve-supervisor-main.ts", "src/run-task.ts"]),
  envEntry("RMD_BUNDLED_WORKERS", "W1-T9370: \"0\" starts every worker a tsx parent spawns from its .ts source instead of a current worker bundle; read once per module at its first start.", ["src/lib/child-entry-argv.ts"]),
  envEntry("RMD_AUTOMATED_RETRO_DECISION", "Carries an automated retro decision into retro subprocess handling.", ["src/lib/retro-subprocess.ts", "src/run-task.ts"]),
  envEntry("RMD_CASH_EASTUS_API_KEY", "Daemon-only key for cash deployments on the EastUS Azure account.", ["src/lib/worker-provider.ts"]),
  envEntry("RMD_CASH_WEB_SEARCH_API_KEY", "Supplies the daemon's own credential for brokered cash-worker web search; never copied into a worker environment.", ["src/lib/cash-web-bridge.ts"]),
  envEntry("RMD_CREDENTIAL_CONSUMER", "Non-secret label a harness push gives the git credential socket helper, so the socket's mint row names its consumer.", ["src/lib/git-push.ts", "scripts/git-credential-socket-helper.mjs"]),
  envEntry("RMD_CREDENTIAL_RECEIPT", "Private file where the git credential socket helper records a harness push's credential metadata (scope, mint time, expiry); never the token.", ["src/lib/git-push.ts", "scripts/git-credential-socket-helper.mjs"]),
  envEntry("RMD_CENSUS_SNAPSHOT", "Names the harness git snapshot a fix round's census precheck reads instead of running git (W1-T7182).", ["src/run-task.ts", "src/lib/prompt-render.ts"]),
  envEntry("RMD_FOUNDRY_CLAUDE_API_KEY", "Daemon-only key for the bounded Foundry Opus cash adapter.", ["src/lib/worker-provider.ts"]),
  envEntry("RMD_FOUNDRY_CLAUDE_ENDPOINT", "HTTPS Foundry /anthropic base URL for the bounded Opus cash adapter.", ["src/lib/worker-provider.ts"]),
  envEntry("RMD_FRESHNESS_RESTART_MAX", "Deploy entrypoint knob documented by the containment restart discipline.", ["src/lib/containment.ts"]),
  envEntry("RMD_GH_CACHE_HOME", "Overrides the cache root for shared GitHub reads and cadence state.", ["src/lib/config.ts", "src/lib/github-transport.ts"]),
  envEntry("RMD_GH_CLIENT", "Names the client (claude, codex or agent) a GitHub read through the broker is logged under.", ["src/lib/gh-read-broker.ts"]),
  envEntry("RMD_GH_COOLDOWN_S", "Sets the shared GitHub read floor in seconds; digits only, default 180, and zero disables the floor.", ["src/lib/github-transport.ts"]),
  envEntry("RMD_GH_PACE_ROOT", "Overrides the directory holding the per-login GitHub pacer state shared across Mac accounts.", ["src/lib/gh-read-broker.ts"]),
  envEntry("RMD_GH_READ_BURST", "Overrides the GitHub read burst this process grants inside the shared cadence floor.", ["src/lib/github-transport.ts"]),
  envEntry("RMD_GH_SHARED_READ_GAP_MS", "Overrides the short cross-process gap between shared GitHub reads; not a second cadence budget window.", ["src/lib/github-transport.ts"]),
  envEntry("RMD_GH_TOKEN_COPIED", "Set on an rmd child whose GH_TOKEN is a copy of its parent's: the child renews the copy, keeps it if it cannot, and drops this mark.", ["src/lib/cli-token-renewal.ts"]),
  envEntry("RMD_GH_TRANSPORT_FLOOR", "Selects advisory pacing, enforced refusal, or waiting for the GitHub transport cadence floor.", ["src/lib/github-transport.ts"]),
  envEntry("RMD_GITHUB_WEBHOOK_SECRET_FILE", "Names the file holding the GitHub webhook secret.", ["src/lib/github-event-wake.ts", "src/lib/serve.ts"]),
  envEntry("RMD_GATE_STATE_ROOT", "Set by the host push leaf on the pre-push gate it starts: the state root whose ledger takes the gate's plan lint rows, since the gate's HOME is a throwaway one.", ["src/lib/git-push.ts"]),
  envEntry("RMD_HARNESS_HOOKS_DIR", "Replaces the harness's own hooks/ dir whose pre-push the host push leaf runs; daemon environment, never worker input.", ["src/lib/worktree-git.ts"]),
  envEntry("RMD_HEADROOM_ENABLED", "Overrides the headroom governor on or off for this process.", ["src/lib/config.ts"]),
  envEntry("RMD_IDLE_STARVED_SUPERVISED", "Enables supervised idle-starvation handling for a daemon targeting another repository without an explicit plan.", ["src/run-task.ts"]),
  envEntry("RMD_INBOX_GARDENER_MODE", "Controls the bounded Inbox gardener and wins over config.json inboxGardenerMode: absent/invalid falls back to that key, then off; shadow permits advisory revalidation only, act permits source-proven reversible retirement. Host activation requires separate operator authority (W1-T9284).", ["src/lib/inbox-retirement.ts"]),
  envEntry("RMD_INSTALLATION_REGISTRY_PATH", "Set by the daemon on each run child it spawns: the instance registry file the daemon read at its start; the run child reads only this file for its GitHub App installation share (W1-T13179).", ["src/lib/run-child.ts", "src/lib/installation-budget-start.ts"]),
  envEntry("RMD_INSTALLATION_REGISTRY_OMITS_IDS", "Set to 1 by the daemon on each run child it spawns when the registry file it read is the checkout copy, which names no installation IDs (W1-T13179).", ["src/lib/run-child.ts", "src/lib/installation-budget-start.ts"]),
  envEntry("RMD_INSTALLATION_MAX_WAIT_MS", "Set by the daemon on each run child it spawns: its poll interval, the longest a run child's GitHub read waits for the installation reset; absent, the child uses a 60 s backstop (W1-T13179).", ["src/lib/run-child.ts", "src/lib/installation-budget-start.ts"]),
  envEntry("RMD_INSTALLATION_SHARE_DIVISOR", "Set by the daemon on each run child it spawns: the host worker budget that splits the run children's one share of the GitHub App installation (W1-T12950).", ["src/lib/run-child.ts", "src/lib/installation-budget-start.ts"]),
  envEntry("RMD_INSTANCE_NAME", "Names this daemon's registry instance inside its container; set by deploy/recycle-container.sh --instance and the installed launcher, and preferred by the SRE lane over the state-root match (W1-T9500).", ["src/lib/sre-lane.ts", "src/lib/sweep.ts", "src/run-task.ts"]),
  envEntry("RMD_INSTANCE_REGISTRY", "Path to the legacy daemon instance catalog that rmd pause/resume resolve their target instance through (W1-T7727); selected readers use this only as a compatibility alias when RMD_SELECTED_INSTANCE_REGISTRY is absent.", ["src/run-task.ts", "src/lib/sweep.ts"]),
  envEntry("RMD_SELECTED_INSTANCE_REGISTRY", "Explicit active-selection registry path; when present it wins for selected readers and an invalid value refuses rather than falling back to the legacy catalog path.", ["src/lib/instance-registry-selection.ts", "src/run-task.ts", "src/cli/commands/run-task-verb.ts", "src/cli/commands/daemon.ts", "src/lib/sweep.ts", "src/lib/sre-lane.ts"]),
  envEntry("RMD_INSTANCE_REGISTRY_DIGEST", "Optional exact selected-registry byte binding carried by trusted lifecycle launchers; absence preserves local selection and a mismatch refuses selected runtime execution, never legacy fallback or publication permission.", ["src/lib/instance-registry-selection.ts", "deploy/recycle-container.sh", "deploy/serve-container.sh"]),
  envEntry("RMD_INSTANCE_REGISTRY_FILE_BINDING", "Original selected file identity, digest and instance carried across qualified host/container namespaces; trusted daemon adoption refuses a different physical file even with identical bytes.", ["src/lib/instance-registry-selection.ts", "deploy/recycle-container.sh"]),
  envEntry("RMD_MAIL_COMMAND", "Overrides the mail command used for notification delivery.", ["src/lib/notify.ts"]),
  envEntry("RMD_MEASUREMENT_CADENCE_CHILD_CONFIG", "Carries the daemon's Config as JSON to the measurement-cadence child so it measures the daemon's root, never $HOME's.", ["src/lib/measurement-cadence.ts"]),
  envEntry("RMD_OPENWEIGHT_API_KEY", "Supplies the Azure API key to the daemon-local open-weight adapter; it is never copied into a worker environment.", ["src/lib/worker-provider.ts"]),
  envEntry("RMD_OPERATOR_IDENTITY_PATH", "Names the read-only mounted file holding serve's operator identity when config.json has none.", ["src/lib/operator-identity-file.ts"]),
  envEntry("RMD_OPERATOR_MCP_URL", "Selects the existing control-server origin used by the operator MCP bridge.", ["src/lib/operator-mcp.ts"]),
  envEntry("RMD_OVER_LIVE_REVIEW", "An operator's reason to push or update a branch over a live review's head hold (W1-T15389); the write goes ahead and its head_write.over_live_review row records the reason. The fleet never sets it.", ["src/lib/branch-update.ts"]),
  envEntry("RMD_PREOPEN_GATE", "Set to full to restore the fleet pre-open gate's full fast tier; anything else or unset runs the light job set (rmd preflight --light), which skips rule-checks and the census suites that hosted CI still requires.", ["src/lib/preopen-gate.ts"]),
  envEntry("RMD_PREPUSH_GATES", "Disarms hooks/pre-push only when exactly \"0\"; the one daemon variable the host push gate's allowlisted env keeps.", ["src/lib/git-push.ts"]),
  envEntry("RMD_PROOF_SANDBOX_REQUIRED", "Set to 1 to leave a proof unrun when its sandbox cannot start; GitHub's proof check sets it for the checks it starts.", ["src/lib/review.ts"]),
  envEntry("RMD_PROVIDER_AUTH_PROFILES", "Supplies the server-side JSON catalog of provider authentication profiles.", ["src/lib/provider-auth-sessions.ts"]),
  envEntry("RMD_READ_MODEL_DB_DIR", "Maps one state dir to the directory holding its read-model DB files as <stateDir>:<dir>; set by deploy/scratch-mounts.sh.", ["src/lib/read-model-db.ts"]),
  envEntry("RMD_READ_MODEL_PROCESS", "Set to on to run serve's read-model worker as a child process instead of a thread; default off.", ["src/lib/read-model-worker.ts"]),
  envEntry("RMD_DEPLOY_STEP_ENDS_AT", "Carries the epoch second at which the watchdog tick ends its deploy step; set by the launcher that deploy/install-host-units.sh renders.", ["src/lib/deployer.ts"]),
  envEntry("RMD_RECYCLE_WAIT_S", "Sets the operator's own wait for runs in flight in a recycle; the deployer compares it with the time its deploy step has left.", ["src/lib/deployer.ts"]),
  envEntry("RMD_RESTART_THROTTLE_S", "Documents restart throttling excluded from proof environments.", ["src/lib/review.ts"]),
  envEntry("RMD_RESOURCE_POLICY_CONTAINER", "Selects the container checked for deployed resource policy and mount drift.", ["src/lib/deployer.ts"]),
  envEntry("RMD_RESOURCE_POLICY_ROLE", "Selects the serve or build resource policy for deployment checks.", ["src/lib/deployer.ts"]),
  envEntry("RMD_REVIVAL_LOG", "Names the host watchdog's revival log, which the launcher hands rmd progress-watchdog so a container that died before node counts as a crash loop.", ["src/lib/progress-watchdog.ts"]),
  envEntry("RMD_RUN_CHILD_DIR", "Marks a run child so credential readers never fall back to the daemon's socket.", ["src/run-child-main.ts", "src/lib/secret-boundary.ts"]),
  envEntry("RMD_RUN_CHILD_GIT_SOCKET", "Carries the run child's own git credential socket to its worker spawns.", ["src/run-child-main.ts", "src/lib/secret-boundary.ts"]),
  envEntry("RMD_RUN_CHILD_LAUNCHER_TUNABLES", "Set by the daemon on a run child whose GLIBC_TUNABLES it extended: the value before, which the child restores before it starts anything (W1-T18940).", ["src/lib/run-child-allocator.ts"]),
  envEntry("RMD_SELF_SYNC_DONE", "Guards CLI self-sync re-exec loops.", ["src/lib/self-sync.ts", "src/lib/commit-message.ts", "src/run-task.ts"]),
  envEntry("RMD_SERVE_HOST", "Overrides operator console bind hosts.", ["src/lib/serve.ts", "src/lib/launchd.ts", "src/run-task.ts"]),
  envEntry("RMD_SERVE_PORT", "Selects the deployment port and overrides serve.port for local serve and Inbox CLI port resolution.", ["src/lib/inbox-cli-serve.ts", "deploy/serve-container.sh", "deploy/host-update.sh"]),
  envEntry("RMD_SERVE_API_URL", "Base URL the daemon's own service client posts to Serve on; deploy/recycle-container.sh sets it to Serve's container name on Serve's Docker network. Unset or not an http(s) URL, the client uses consoleUrl. Never a human-facing link.", ["src/lib/config.ts"]),
  envEntry("RMD_SERVE_GENS_DIR", "Names the directory holding the serve supervisor's two generation slots and its handoff.off switch.", ["src/lib/serve-supervisor-main.ts"]),
  envEntry("RMD_SERVE_HANDOFF", "Set to off to make the serve supervisor answer a handoff request with today's drain and container restart.", ["src/lib/serve-supervisor.ts"]),
  envEntry("RMD_SERVE_HOOK_PORT", "The port the serve supervisor's webhook listener thread answers POST /v1/hooks/github on, off every main thread; unset, no listener starts (W1-T14986).", ["src/lib/github-hook-listener.ts"]),
  envEntry("RMD_SERVE_INGEST_TOKEN", "Supplies serve's optional bearer token that is accepted only on the incident ingest route.", ["src/lib/serve.ts"]),
  envEntry("RMD_SERVE_INGEST_TOKEN_FILE", "Names the read-only mounted file holding serve's incident ingest token when RMD_SERVE_INGEST_TOKEN is unset.", ["src/lib/serve.ts"]),
  envEntry("RMD_SERVE_NETWORK", "Declares container-network context for serve wildcard binds.", ["src/lib/serve.ts"]),
  envEntry("RMD_SERVE_READ_DEADLINE", "Defaults to shadow, which records late reads. Set to enforce to serve the committed body or return a retryable 503 at the deadline.", ["src/lib/serve-read-deadline.ts"]),
  envEntry("RMD_SERVE_READ_DEADLINE_MS", "Sets the serve read deadline in milliseconds. Defaults to 4000 when unset or invalid.", ["src/lib/serve-read-deadline.ts"]),
  envEntry("RMD_SERVE_READY_SOCKET", "Names the private unix socket a supervised standby serve answers readiness on.", ["src/lib/serve-generation.ts"]),
  envEntry("RMD_SERVE_ROLE", "Set to standby by the serve supervisor so serve warms and waits for promotion before binding its port.", ["src/lib/serve-generation.ts"]),
  envEntry("RMD_SPAWN_HELPER", "Switch for the small long-lived spawn helper that the daemon and each run child start, which awaited child spawns route through; it starts unless the value is off, and off keeps every spawn direct.", ["src/lib/daemon.ts"]),
  envEntry("RMD_SRE_LANE", "Opts a daemon instance into running the SRE lane.", ["src/run-task.ts"]),
  envEntry("RMD_TASK_PRECONDITION_READ", "Set to 1 on a task precondition read subprocess so a nested precondition check refuses as recursive-read instead of spawning again.", ["src/lib/plan.ts"]),
  envEntry("RMD_WORKER_EGRESS", "Selects the worker egress mode when the spawn arguments do not specify one.", ["src/lib/worker.ts"]),
  envEntry("RMD_WORKER_HOME_DIR", "Maps one config root to the directory holding its worker homes as <root>:<dir>; set by deploy/scratch-mounts.sh.", ["src/lib/config.ts"]),
  envEntry("RMD_BIN_DIR", "Overrides the installed host command directory checked by rmd doctor.", ["src/lib/report-commands.ts"]),
  envEntry("RMD_ESCALATION_REPOSITORY", "Names the <owner>/<name> repository a fleet escalation files its issue in, read ahead of the host's plan destination; a value not of that form files nowhere.", ["src/lib/escalate.ts"]),
  envEntry("RMD_FLEET_INSTALL_DIR", "Overrides the fleet install checkout used to check and restore host cron scripts in rmd doctor.", ["src/lib/report-commands.ts"]),
  envEntry("RMD_CLEANUP_PATH", "Overrides the installed six-hour cleanup script path checked by rmd doctor.", ["src/lib/report-commands.ts"]),
  envEntry("RMD_TMP_SWEEP_PATH", "Overrides the installed temporary sweep script path checked by rmd doctor.", ["src/lib/report-commands.ts"]),
];

function configField(
  name: string,
  type: string,
  optional: boolean,
  defaultValue: unknown,
  source: string,
  description: string,
  shape: ValueSchema,
): ConfigFieldSchema {
  return { name, type, optional, default: defaultValue, source, description, shape };
}

function envEntry(name: string, purpose: string, readBy: readonly string[]): EnvRegistryEntry {
  return { name, purpose, readBy };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeExpected(schema: ValueSchema): string {
  switch (schema.kind) {
    case "string":
    case "number":
    case "boolean":
      return schema.kind;
    case "enum":
      return `one of ${schema.values.map((v) => JSON.stringify(v)).join(", ")}`;
    case "nullable":
      return `${describeExpected(schema.value)} or null`;
    case "array":
      return `${describeExpected(schema.element)}[]`;
    case "object":
      return "object";
    case "record":
      return `map of string to ${describeExpected(schema.value)}`;
    case "dailyCap":
      return "number or null, or a pair { normal, squeezed } of numbers";
  }
}

/**
 * Why the shape check refuses a daily cash cap, or undefined when it accepts the cap (W1-T12186).
 *
 * The rule: the cap is null, a finite number, or exactly the two finite numbers `normal` and
 * `squeezed`. No figure is below zero, and `squeezed` is not below `normal`.
 *
 * `effectiveCashCapUsd` (src/lib/worker-provider.ts) refuses a pair in the wrong order at the first
 * paid request. This check refuses it when the config loads, so the operator reads the cause then.
 */
function dailyCapIssue(value: unknown): string | undefined {
  const expected = `expected ${describeExpected({ kind: "dailyCap" })}`;
  if (value === null) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return expected;
    return value < 0 ? `${expected}; the cap is below zero (${value})` : undefined;
  }
  if (!isPlainRecord(value)) return expected;
  const extra = Object.keys(value).filter((key) => key !== "normal" && key !== "squeezed");
  if (extra.length > 0) return `${expected}; unexpected member ${extra.map((key) => JSON.stringify(key)).join(", ")}`;
  for (const member of ["normal", "squeezed"] as const) {
    const figure = value[member];
    if (figure === undefined) return `${expected}; ${member} is missing`;
    if (typeof figure !== "number" || !Number.isFinite(figure)) return `${expected}; ${member} is not a finite number`;
    if (figure < 0) return `${expected}; ${member} is below zero (${figure})`;
  }
  const { normal, squeezed } = value as { normal: number; squeezed: number };
  if (squeezed < normal) {
    return `squeezed ($${squeezed}) is below normal ($${normal}): a squeeze day must not buy less than a normal day. If the two figures were swapped, swap them back`;
  }
  return undefined;
}

function validateValue(value: unknown, schema: ValueSchema, path: string, issues: ConfigShapeIssue[]): void {
  switch (schema.kind) {
    case "string":
      if (typeof value !== "string") issues.push({ path, message: `expected ${describeExpected(schema)}` });
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) issues.push({ path, message: `expected ${describeExpected(schema)}` });
      return;
    case "boolean":
      if (typeof value !== "boolean") issues.push({ path, message: `expected ${describeExpected(schema)}` });
      return;
    case "enum":
      if (typeof value !== "string" || !schema.values.includes(value)) {
        issues.push({ path, message: `expected ${describeExpected(schema)}` });
      }
      return;
    case "nullable":
      if (value !== null) {
        const firstNewIssue = issues.length;
        validateValue(value, schema.value, path, issues);
        for (let i = firstNewIssue; i < issues.length; i++) {
          issues[i] = { path: issues[i]!.path, message: `expected ${describeExpected(schema)}` };
        }
      }
      return;
    case "array":
      if (!Array.isArray(value)) {
        issues.push({ path, message: `expected ${describeExpected(schema)}` });
        return;
      }
      value.forEach((item, i) => validateValue(item, schema.element, `${path}[${i}]`, issues));
      return;
    case "object":
      if (!isPlainRecord(value)) {
        issues.push({ path, message: `expected ${describeExpected(schema)}` });
        return;
      }
      validateObject(value, schema.fields, path, issues);
      return;
    case "record":
      if (!isPlainRecord(value)) {
        issues.push({ path, message: `expected ${describeExpected(schema)}` });
        return;
      }
      for (const key of Object.keys(value)) {
        validateValue(value[key], schema.value, `${path}.${key}`, issues);
      }
      return;
    case "dailyCap": {
      const issue = dailyCapIssue(value);
      if (issue !== undefined) issues.push({ path, message: issue });
      return;
    }
  }
}

function validateObject(
  value: unknown,
  fields: readonly ConfigFieldSchema[],
  path: string,
  issues: ConfigShapeIssue[],
): void {
  if (!isPlainRecord(value)) {
    issues.push({ path, message: "expected object" });
    return;
  }

  const allowed = new Set(fields.map((field) => field.name));
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) issues.push({ path: path === "<root>" ? key : `${path}.${key}`, message: "unexpected field" });
  }

  for (const field of fields) {
    const fieldPath = path === "<root>" ? field.name : `${path}.${field.name}`;
    if (!(field.name in value) || value[field.name] === undefined) {
      if (!field.optional) issues.push({ path: fieldPath, message: "required field is missing" });
      continue;
    }
    validateValue(value[field.name], field.shape, fieldPath, issues);
  }
}

/** W1-T10837: the default (unmapped) cash key env — the one `src/lib/worker-provider.ts`'s
 *  `OPENWEIGHT_API_KEY_ENV` also names. Kept as its own literal here (never imported from
 *  worker-provider.ts, which imports FROM this module) rather than risk a cycle; `ENV_REGISTRY`
 *  below already carries the same literal a second time for the same reason. */
export const DEFAULT_CASH_KEY_ENV = "RMD_OPENWEIGHT_API_KEY";

/** The cash-key env shape a `cashDeploymentEndpoints` entry's `keyEnv` must satisfy when it is not
 *  {@link DEFAULT_CASH_KEY_ENV} — `RMD_CASH_<NAME>_API_KEY` (design iii). */
const CASH_DEPLOYMENT_KEY_ENV_PATTERN = /^RMD_CASH_[A-Z0-9]+(?:_[A-Z0-9]+)*_API_KEY$/;

/** Whether `keyEnv` is a safe name for a `cashDeploymentEndpoints` entry to carry (design iii): a
 *  config-named env var is a way to send ANY daemon secret to a URL, so only the default cash key
 *  or the cash-key shape is accepted — never an arbitrary operator-chosen name. */
export function isAllowedCashDeploymentKeyEnv(keyEnv: string): boolean {
  return keyEnv === DEFAULT_CASH_KEY_ENV || CASH_DEPLOYMENT_KEY_ENV_PATTERN.test(keyEnv);
}

/** The two Azure hostname families a cash endpoint may use — the same shape
 *  `unbilledAzureOpenAi429Policy` (src/lib/worker-provider.ts) already checks. Duplicated rather
 *  than imported: worker-provider.ts imports types FROM config-schema.ts, so the reverse edge
 *  would be a cycle. */
const AZURE_COGNITIVE_HOST_SUFFIXES = [".openai.azure.com", ".cognitiveservices.azure.com"] as const;

/** `undefined` when `raw` is an https Azure Cognitive Services / Azure OpenAI URL, else the issue
 *  message to report — carrying the URL parser's OWN reason when `raw` could not even be parsed,
 *  rather than erasing that detail into the same generic message a wrong host gets. */
function azureCognitiveEndpointIssue(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `must be an https Azure Cognitive Services or Azure OpenAI URL, got ${JSON.stringify(raw)} (${reason})`;
  }
  if (url.protocol === "https:" && AZURE_COGNITIVE_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix))) return undefined;
  return `must be an https Azure Cognitive Services or Azure OpenAI URL, got ${JSON.stringify(raw)}`;
}

/**
 * W1-T10837 design (iii): refuse `workerProviders.cashDeploymentEndpoints` BY NAME at config load
 * when an entry's `keyEnv` is outside {@link isAllowedCashDeploymentKeyEnv} or its `endpoint` is
 * not an https Azure Cognitive Services / Azure OpenAI URL ({@link azureCognitiveEndpointIssue}) —
 * run only once the generic shape pass above has confirmed the map and its entries are plain
 * records, so this never re-reports a shape issue the caller already raised a second way.
 */
function validateCashDeploymentEndpoints(raw: Record<string, unknown>, issues: ConfigShapeIssue[]): void {
  const workerProviders = raw.workerProviders;
  if (!isPlainRecord(workerProviders)) return;
  const map = workerProviders.cashDeploymentEndpoints;
  if (map === undefined || map === null || !isPlainRecord(map)) return;
  for (const [deployment, entry] of Object.entries(map)) {
    if (!isPlainRecord(entry)) continue;
    const path = `workerProviders.cashDeploymentEndpoints.${deployment}`;
    const { endpoint, keyEnv } = entry as { endpoint?: unknown; keyEnv?: unknown };
    if (typeof keyEnv === "string" && !isAllowedCashDeploymentKeyEnv(keyEnv)) {
      issues.push({
        path: `${path}.keyEnv`,
        message: `must be ${DEFAULT_CASH_KEY_ENV} or match RMD_CASH_<NAME>_API_KEY, got ${JSON.stringify(keyEnv)}`,
      });
    }
    if (typeof endpoint === "string") {
      const endpointIssue = azureCognitiveEndpointIssue(endpoint);
      if (endpointIssue) issues.push({ path: `${path}.endpoint`, message: endpointIssue });
    }
  }
}

/** W1-T15816: the semantic rules the generic shape pass cannot say — run only once `previewSurface` is a plain
 *  record, so a shape issue is never reported twice. Mirrors what `declaredPreviewSurface` accepts, so a config that
 *  loads is a surface the harness will actually capture rather than silently ignore. */
function validatePreviewSurface(raw: Record<string, unknown>, issues: ConfigShapeIssue[]): void {
  const surface = raw.previewSurface;
  if (!isPlainRecord(surface)) return;
  const { command, url, routes, startTimeoutMs } = surface;
  if (Array.isArray(command) && (command.length === 0 || command.some((c) => c === "")))
    issues.push({ path: "previewSurface.command", message: "must be a non-empty argv with no empty member" });
  if (typeof url === "string" && !/^https?:\/\/[^\s/]+\/?$/.test(url))
    issues.push({ path: "previewSurface.url", message: `must be an http(s) origin such as http://127.0.0.1:4173, got ${JSON.stringify(url)}` });
  if (Array.isArray(routes)) {
    if (routes.length === 0) issues.push({ path: "previewSurface.routes", message: "must declare at least one route" });
    routes.forEach((entry, i) => {
      if (!isPlainRecord(entry)) return;
      if (typeof entry.route === "string" && !entry.route.startsWith("/"))
        issues.push({ path: `previewSurface.routes[${i}].route`, message: `must start with /, got ${JSON.stringify(entry.route)}` });
      if (Array.isArray(entry.paths) && (entry.paths.length === 0 || entry.paths.some((p) => p === "")))
        issues.push({ path: `previewSurface.routes[${i}].paths`, message: "must be a non-empty list with no empty member" });
    });
  }
  if (typeof startTimeoutMs === "number" && startTimeoutMs <= 0)
    issues.push({ path: "previewSurface.startTimeoutMs", message: `must be positive, got ${startTimeoutMs}` });
}

export function validateConfigShape(raw: unknown, source: string): Config {
  const issues: ConfigShapeIssue[] = [];
  validateObject(raw, [...CONFIG_SCHEMA, PREVIEW_SURFACE_FIELD], "<root>", issues);
  if (isPlainRecord(raw)) {
    validateCashDeploymentEndpoints(raw, issues);
    validatePreviewSurface(raw, issues);
    const topK = raw.inboxDraftTopK;
    if (typeof topK === "number" && !(Number.isInteger(topK) && topK > 0)) issues.push({ path: "inboxDraftTopK", message: `expected a positive integer, got ${topK}` });
  }
  if (issues.length > 0) throw new ConfigShapeError(source, issues);
  return raw as Config;
}

/** W1-T10837: this deployment's endpoint ONLY — the mapped entry's `endpoint` when
 *  `workerProviders.cashDeploymentEndpoints` names `deployment`, else the default
 *  {@link Config.workerProviders}'s `cashEndpoint` (falling back to the deprecated
 *  `openweightEndpoint`, W1-T3607). Never touches the key or the environment, so a caller that
 *  must not require a key present (the replay-harness fingerprint, a pre-flight URL build) uses
 *  this instead of {@link cashDeploymentTarget}. THE one place every cash endpoint reader resolves
 *  a deployment's endpoint from now on. */
export function cashDeploymentEndpoint(config: Pick<Config, "workerProviders">, deployment: string): string | undefined {
  return config.workerProviders?.cashDeploymentEndpoints?.[deployment]?.endpoint
    ?? config.workerProviders?.cashEndpoint
    ?? config.workerProviders?.openweightEndpoint;
}

/** W1-T10837: the env var carrying `deployment`'s key — the mapped entry's `keyEnv` when the map
 *  names it, else {@link DEFAULT_CASH_KEY_ENV}. */
export function cashDeploymentKeyEnv(config: Pick<Config, "workerProviders">, deployment: string): string {
  return config.workerProviders?.cashDeploymentEndpoints?.[deployment]?.keyEnv ?? DEFAULT_CASH_KEY_ENV;
}

/** A deployment's resolved {endpoint, key, keyEnv}, or why it could not be resolved. `mapped` is
 *  true exactly when `deployment` is named in `workerProviders.cashDeploymentEndpoints` — a reader
 *  that borrows the default key for a mapped-but-unready deployment would bill it to the WRONG
 *  account (design iii), so `reason: "no-key"` carries `mapped` for callers that must refuse rather
 *  than fall back. */
export type CashDeploymentTargetResult =
  | { ok: true; endpoint: string; key: string; keyEnv: string; mapped: boolean }
  | { ok: false; reason: "no-endpoint" }
  | { ok: false; reason: "no-key"; keyEnv: string; mapped: boolean };

/**
 * THE ONE RESOLVER (W1-T10837 design ii) every cash endpoint reader that also needs a key resolves
 * a deployment through: a deployment named in `workerProviders.cashDeploymentEndpoints` is sent to
 * its OWN endpoint with the key read from its OWN `keyEnv`; a deployment the map does not name
 * keeps the default `cashEndpoint` (then the deprecated `openweightEndpoint`) and
 * {@link DEFAULT_CASH_KEY_ENV} — byte-identical to a host with no map at all. A MAPPED deployment
 * whose `keyEnv` is unset in the daemon environment is NOT READY: this never falls back to the
 * default key, which belongs to a different account (design iii) — it returns `reason: "no-key"`,
 * `mapped: true` instead.
 */
export function cashDeploymentTarget(
  config: Pick<Config, "workerProviders">,
  deployment: string,
  env: NodeJS.ProcessEnv = process.env,
): CashDeploymentTargetResult {
  const endpoint = cashDeploymentEndpoint(config, deployment);
  if (typeof endpoint !== "string" || endpoint.trim() === "") return { ok: false, reason: "no-endpoint" };
  const mapped = config.workerProviders?.cashDeploymentEndpoints?.[deployment] !== undefined;
  const keyEnv = cashDeploymentKeyEnv(config, deployment);
  const key = env[keyEnv];
  if (!key) return { ok: false, reason: "no-key", keyEnv, mapped };
  return { ok: true, endpoint, key, keyEnv, mapped };
}

/** One Azure account this host is configured to read from: the default `cashEndpoint` (then
 *  `openweightEndpoint`) account, plus every distinct endpoint named in
 *  `workerProviders.cashDeploymentEndpoints` — deduped by endpoint, since several deployment ids
 *  may share one account. The cash model catalog ({@link readCashModelCatalog} in
 *  src/lib/model-availability.ts) reads every one of these WITH ITS OWN KEY and unions the result,
 *  so a deployment on a second account counts as "listed by cash" (W1-T10837 design ii). */
export interface CashAccount {
  endpoint: string;
  keyEnv: string;
}

export function cashConfiguredAccounts(config: Pick<Config, "workerProviders">): CashAccount[] {
  const accounts: CashAccount[] = [];
  const seen = new Set<string>();
  const defaultEndpoint = config.workerProviders?.cashEndpoint ?? config.workerProviders?.openweightEndpoint;
  if (typeof defaultEndpoint === "string" && defaultEndpoint.trim() !== "") {
    accounts.push({ endpoint: defaultEndpoint, keyEnv: DEFAULT_CASH_KEY_ENV });
    seen.add(defaultEndpoint);
  }
  for (const entry of Object.values(config.workerProviders?.cashDeploymentEndpoints ?? {})) {
    if (seen.has(entry.endpoint)) continue;
    seen.add(entry.endpoint);
    accounts.push({ endpoint: entry.endpoint, keyEnv: entry.keyEnv });
  }
  return accounts;
}
