/**
 * W1-T4227 — THE FLEET'S ONE REGISTRY: the repo-tracked `daemon-instances.yaml`, read as
 * Account → Project → Repository → Instance.
 *
 * Before this module the fleet's repos and instances lived in four places that disagreed (the
 * console's hard-coded repository list, core's `managed-repos.json`, the host's
 * `/etc/remudero/daemon-instances.yaml` — which omits core — and the console's instance env var).
 * The repo-tracked registry already declared all three daemons for `deploy/recycle-container.sh`,
 * so it is the one that grows the project layer: each instance names its `project` (absent →
 * {@link DEFAULT_PROJECT}) and its `github_repo` (`owner/name`).
 *
 * DELIBERATELY THE SHELL READERS' LINE GRAMMAR, NOT A GENERAL YAML PARSER — the same choice
 * `deployer.ts`'s `daemonInstanceRows` made and for the same reason: `recycle-container.sh` and
 * `install-host-units.sh` read this file with `awk` (an instance is a 2-space-indented key, a field
 * a 4-space-indented `key: value`), and a reader that accepted shapes the scripts cannot see would
 * describe a fleet the deploy path does not run. Anything outside that grammar inside the
 * `instances:` block is a named refusal here, never a silently skipped line.
 *
 * `repo:` KEEPS ITS EXISTING MEANING — the bare name `rmd daemon --repo` is launched with — because
 * both scripts pass it straight to the daemon. The `owner/name` identity is the new `github_repo`
 * field; a registry that has not grown it yet may carry `owner/name` in `repo:` itself.
 *
 * W1-T4265 — THE ONBOARDING GATE: each instance also names its `mode` (`shadow` | `live`, absent
 * → `live`, so a registry row written before this task parses exactly as it always has). A
 * shadow instance's worker (`instanceMode`, `src/run-task.ts`) runs real tasks and opens real
 * pull requests, but never arms or merges one — proven in shadow before a newly onboarded repo
 * goes live (W1-T4266 flips this field, through a reviewed pull request, never a direct write to
 * disk).
 */
import { RmdError } from "./errors.js";

/** The project an instance belongs to when its registry row names none — a standalone repo. */
export const DEFAULT_PROJECT = "default";

/** Where the watchdog on the fleet host converges from; `GET /v1/registry` compares against it. */
export const DEFAULT_HOST_INSTANCE_REGISTRY_PATH = "/etc/remudero/daemon-instances.yaml";

export const SELECTED_INSTANCE_REGISTRY_FIELDS: readonly string[] = Object.freeze([
  "repo", "github_repo", "project", "retired", "mode", "primary", "state_dir",
  "container_name", "service_user", "image", "max_old_space_mb", "malloc_arena_max", "service_name",
  "watchdog_service_name", "watchdog_timer_name", "launcher_path", "revival_log",
  "gh_app_id", "gh_app_installation_id", "gh_app_private_key_path", "gh_app_private_key_host_path",
  "claude_dir", "codex_dir", "container_config_dir", "escalation_repository",
]);

export type InstanceRegistryErrorCode =
  | "no_instances_block"
  | "malformed_line"
  | "duplicate_instance"
  | "duplicate_field"
  | "missing_repo"
  | "invalid_repo"
  | "invalid_project"
  | "invalid_retired"
  | "invalid_mode"
  | "invalid_primary"
  | "invalid_escalation_repository"
  | "duplicate_primary"
  | "no_primary"
  | "duplicate_live_repo";

/** A registry the parser refuses. `code` is stable for callers; `message` names the line/instance. */
export class InstanceRegistryError extends RmdError {
  readonly code: InstanceRegistryErrorCode;
  constructor(code: InstanceRegistryErrorCode, message: string) {
    super("registry", 1, `instance registry ${code}: ${message}`, { code });
    this.name = "InstanceRegistryError";
    this.code = code;
  }
}

export interface RegistryInstance {
  /** The instance name — the 2-space key, and the `/v1/i/<name>` prefix segment. */
  name: string;
  project: string;
  /** `owner/name` on GitHub. */
  repo: string;
  /** False only when the row says `retired: true`; a retired row may reuse a live row's repo. */
  live: boolean;
  /**
   * W1-T4265 — `shadow` or `live`. Absent `mode:` ⇒ `"live"`, so every registry row that predates
   * this field (every instance declared before this task) is unchanged. A shadow instance's own
   * worker never arms or merges a pull request (`instanceMode`,
   * `resolveShadowInstanceArmPermission`, `src/run-task.ts`) — the onboarding gate a new repo is
   * proven through before it goes live (W1-T4266 flips this field, through a reviewed pull
   * request, never a direct write).
   */
  mode?: "shadow" | "live";
  /**
   * W1-T4527 — true on the one live instance that decides a release. Present only when the live row
   * declares `primary:`; a retired row's `primary` is ignored (never carried here).
   */
  primary?: boolean;
  /**
   * W1-T15071 — the private repository this instance's escalation issues are filed in (`owner/name`), present only
   * when the row declares `escalation_repository:`. Never carried by the public projection ({@link projectRegistry}).
   */
  escalationRepository?: string;
}

export interface InstanceRegistry {
  /** Every declared instance, in file order. */
  instances: RegistryInstance[];
}

const INSTANCE_LINE = /^ {2}([A-Za-z0-9_-]+):\s*$/;
const FIELD_LINE = /^ {4}([A-Za-z_]+):\s*(.*)$/;
const OWNER_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PROJECT_ID = /^[a-z0-9][a-z0-9_-]*$/;

interface RawInstance {
  name: string;
  fields: Map<string, string>;
}

/** `owner/name` in GitHub's alphabet; a name of dots only would leave a checkout directory. */
function isOwnerName(value: string): boolean {
  return OWNER_NAME.test(value) && !/(^|\/)\.+(\/|$)/.test(value);
}

/** The `instances:` block as raw rows, in the shell readers' grammar. */
function scanInstances(text: string): RawInstance[] {
  const rows: RawInstance[] = [];
  const byName = new Map<string, RawInstance>();
  let inInstances = false;
  let sawBlock = false;
  let current: RawInstance | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    // The awk readers strip a trailing ` # …` comment before matching; so does this.
    const line = lines[i].replace(/\s+#.*$/, "").replace(/\s+$/, "");
    if (line === "" || /^\s*#/.test(line)) continue;
    if (/^instances:$/.test(line)) {
      inInstances = true;
      sawBlock = true;
      continue;
    }
    if (/^\S/.test(line)) {
      // Any other top-level key ends the block, as in `daemonInstanceRows`.
      inInstances = false;
      current = undefined;
      continue;
    }
    if (!inInstances) continue;
    const instance = INSTANCE_LINE.exec(line);
    if (instance) {
      const name = instance[1];
      if (byName.has(name)) throw new InstanceRegistryError("duplicate_instance", `instance '${name}' is declared twice (line ${i + 1})`);
      current = { name, fields: new Map() };
      byName.set(name, current);
      rows.push(current);
      continue;
    }
    const field = FIELD_LINE.exec(line);
    if (field && current) {
      const [, key, rawValue] = field;
      if (current.fields.has(key)) {
        throw new InstanceRegistryError("duplicate_field", `instance '${current.name}' declares '${key}' twice (line ${i + 1})`);
      }
      current.fields.set(key, rawValue.replace(/^"|"$/g, ""));
      continue;
    }
    throw new InstanceRegistryError("malformed_line", `line ${i + 1} is neither an instance name nor a 4-space 'key: value' field`);
  }
  if (!sawBlock) throw new InstanceRegistryError("no_instances_block", "no top-level 'instances:' block");
  return rows;
}

/**
 * The declared instance NAMES only — enough to compare two registries, and tolerant of a registry
 * that has not grown the project layer (the host's copy). Same grammar and the same structural
 * refusals as {@link parseInstanceRegistry}.
 */
export function parseInstanceNames(text: string): string[] {
  return scanInstances(text).map((row) => row.name);
}

/** Parses and validates the registry: unique instance names, one live instance per repo. */
export function parseInstanceRegistry(text: string): InstanceRegistry {
  const instances = scanInstances(text).map((row): RegistryInstance => {
    const declared = row.fields.get("github_repo") ?? row.fields.get("repo");
    if (declared === undefined || declared === "") {
      throw new InstanceRegistryError("missing_repo", `instance '${row.name}' declares no github_repo (owner/name)`);
    }
    if (!OWNER_NAME.test(declared)) {
      throw new InstanceRegistryError("invalid_repo", `instance '${row.name}' repo '${declared}' is not owner/name`);
    }
    const project = row.fields.get("project") ?? DEFAULT_PROJECT;
    if (!PROJECT_ID.test(project)) {
      throw new InstanceRegistryError("invalid_project", `instance '${row.name}' project '${project}' is not a lower-case id`);
    }
    const retired = row.fields.get("retired");
    if (retired !== undefined && retired !== "true" && retired !== "false") {
      throw new InstanceRegistryError("invalid_retired", `instance '${row.name}' retired must be true or false`);
    }
    // W1-T4265: absent ⇒ "live" — an existing registry row that has not grown this field yet
    // parses exactly as it always has (design: "absent = live, so existing instances are
    // unchanged").
    const mode = row.fields.get("mode");
    if (mode !== undefined && mode !== "shadow" && mode !== "live") {
      throw new InstanceRegistryError("invalid_mode", `instance '${row.name}' mode '${mode}' is not "shadow" or "live"`);
    }
    // W1-T4527: a retired row's `primary` is ignored, so it is validated but never carried.
    const primary = row.fields.get("primary");
    if (primary !== undefined && primary !== "true" && primary !== "false") {
      throw new InstanceRegistryError("invalid_primary", `instance '${row.name}' primary must be true or false`);
    }
    // W1-T15071: the escalation repository is validated as `owner/name` here, so a row that cannot name one is refused.
    const escalationRepository = row.fields.get("escalation_repository");
    if (escalationRepository !== undefined && !isOwnerName(escalationRepository)) {
      throw new InstanceRegistryError("invalid_escalation_repository",
        `instance '${row.name}' escalation_repository is not owner/name`);
    }
    // Preserve the shape of pre-mode registry rows as well as their live behavior. Callers
    // resolve an absent mode to live at the decision boundary.
    return {
      name: row.name,
      project,
      repo: declared,
      live: retired !== "true",
      ...(mode === undefined ? {} : { mode }),
      ...(primary === undefined || retired === "true" ? {} : { primary: primary === "true" }),
      ...(escalationRepository === undefined ? {} : { escalationRepository }),
    };
  });
  const liveRepos = new Map<string, string>();
  for (const instance of instances) {
    if (!instance.live) continue;
    const key = instance.repo.toLowerCase();
    const holder = liveRepos.get(key);
    if (holder !== undefined) {
      throw new InstanceRegistryError(
        "duplicate_live_repo",
        `instances '${holder}' and '${instance.name}' are both live for ${instance.repo}`,
      );
    }
    liveRepos.set(key, instance.name);
  }
  // W1-T4527: two primaries is refused here, never resolved by picking one. ZERO is refused by
  // {@link requirePrimaryInstance}, not here: a registry that has not grown the field yet (the host's
  // copy, a fixture) must still parse exactly as it always has.
  primaryOf(instances);
  return { instances };
}

/** The live instance carrying `primary: true`, `undefined` for none; two is a named refusal. */
function primaryOf(instances: readonly RegistryInstance[]): RegistryInstance | undefined {
  const primaries = instances.filter((i) => i.live && i.primary === true);
  if (primaries.length > 1) {
    throw new InstanceRegistryError(
      "duplicate_primary",
      `instances ${primaries.map((i) => `'${i.name}'`).join(" and ")} are both primary`,
    );
  }
  return primaries[0];
}

/**
 * W1-T4527 — the one live instance carrying `primary: true`. Zero is a named `no_primary` refusal
 * and two a `duplicate_primary` one, never a silent pick; a retired row is not a candidate.
 */
export function requirePrimaryInstance(registry: InstanceRegistry): RegistryInstance {
  const primary = primaryOf(registry.instances);
  if (primary === undefined) throw new InstanceRegistryError("no_primary", "no live instance carries 'primary: true'");
  return primary;
}

export interface RegistryProjection {
  projects: Array<{
    id: string;
    repos: Array<{ repo: string; instances: Array<{ name: string; prefix: string }> }>;
  }>;
}

/**
 * The public shape `GET /v1/registry` serves: live instances grouped project → repo, each with
 * the `/v1/i/<name>` prefix it is reached under. Built field by field from names and repos ONLY,
 * so no state dir, credential dir, image or container ever reaches it — even if a row carries them.
 */
export function projectRegistry(registry: InstanceRegistry): RegistryProjection {
  const projects: RegistryProjection["projects"] = [];
  for (const instance of registry.instances) {
    if (!instance.live) continue;
    let project = projects.find((p) => p.id === instance.project);
    if (!project) {
      project = { id: instance.project, repos: [] };
      projects.push(project);
    }
    let repo = project.repos.find((r) => r.repo === instance.repo);
    if (!repo) {
      repo = { repo: instance.repo, instances: [] };
      project.repos.push(repo);
    }
    repo.instances.push({ name: instance.name, prefix: `/v1/i/${instance.name}` });
  }
  return { projects };
}

export interface RegistryDrift {
  hostOnly: string[];
  repoOnly: string[];
}

/** The instance-set difference between the host copy and the repo registry; undefined when equal. */
export function registryDrift(repoNames: readonly string[], hostNames: readonly string[]): RegistryDrift | undefined {
  const repo = new Set(repoNames);
  const host = new Set(hostNames);
  const hostOnly = [...host].filter((n) => !repo.has(n)).sort();
  const repoOnly = [...repo].filter((n) => !host.has(n)).sort();
  return hostOnly.length === 0 && repoOnly.length === 0 ? undefined : { hostOnly, repoOnly };
}

/** W1-T12553: hand `rmd` runs spend from the same installation as the daemons; they take one share. */
export const HAND_RUN_INSTALLATION_SHARES = 1;

/** W1-T12950: the run children of an instance read with the installation token; together they take one share. */
export const RUN_CHILD_INSTALLATION_SHARES = 1;

/** W1-T12950: serve reads with the installation token too; it takes one share. */
export const SERVE_INSTALLATION_SHARES = 1;

/**
 * W1-T12553 — the consumers that share one GitHub App installation: each live instance whose
 * `gh_app_installation_id` is `installationId`, plus {@link HAND_RUN_INSTALLATION_SHARES},
 * {@link RUN_CHILD_INSTALLATION_SHARES} and {@link SERVE_INSTALLATION_SHARES}.
 * An omitted ID establishes no installation identity, except with `countOmitted` (W1-T12670: the
 * checkout copy names no IDs; a larger count only shrinks each share). `undefined` when no live
 * instance declares the installation: the caller sets no budget.
 */
export function installationConsumers(
  registryText: string, installationId: string, opts: { countOmitted?: boolean } = {},
): number | undefined {
  const sharing = scanInstances(registryText).filter((row) => {
    if (row.fields.get("retired") === "true") return false;
    const declared = row.fields.get("gh_app_installation_id");
    if (declared === undefined || declared === "") return opts.countOmitted === true;
    return declared === installationId;
  }).length;
  return sharing === 0 ? undefined
    : sharing + HAND_RUN_INSTALLATION_SHARES + RUN_CHILD_INSTALLATION_SHARES + SERVE_INSTALLATION_SHARES;
}

/** W1-T12670 — the one live instance whose `github_repo` (else `repo`) is `ownerRepo`, ignoring case. */
export function registryInstanceForRepo(
  registryText: string, ownerRepo: string,
): { name: string } | { reason: "no_registry_match" | "several_registry_matches" } {
  const want = ownerRepo.toLowerCase();
  const matches = scanInstances(registryText).filter((row) => row.fields.get("retired") !== "true"
    && (row.fields.get("github_repo") || row.fields.get("repo"))?.toLowerCase() === want);
  if (matches.length === 1) return { name: matches[0]!.name };
  return { reason: matches.length === 0 ? "no_registry_match" : "several_registry_matches" };
}

/** W1-T15071 — what a registry says of the repository an instance's escalation issues are filed in. */
export type RegistryEscalationRepository =
  | { outcome: "named"; repository: string }
  /** The instance's row declares none: the caller's other sources decide. */
  | { outcome: "none" }
  /** The row cannot be read as one repository, so the caller files nowhere: never a guess, never a fallback. */
  | { outcome: "unresolved"; reason: "invalid_escalation_repository" | "several_registry_matches" };

/**
 * W1-T15071 — the `escalation_repository` of the one live instance whose `github_repo` (else `repo`) is `ownerRepo`,
 * ignoring case. Every instance of one fleet names the same private repository here; the issue body names the
 * instance's own repository. Read in the shell readers' line grammar like {@link registryInstanceForRepo}, so a registry
 * that is not wholly valid for {@link parseInstanceRegistry} still answers for the row it is asked about.
 */
export function registryEscalationRepository(registryText: string, ownerRepo: string): RegistryEscalationRepository {
  const want = ownerRepo.toLowerCase();
  const matches = scanInstances(registryText).filter((row) => row.fields.get("retired") !== "true"
    && (row.fields.get("github_repo") || row.fields.get("repo"))?.toLowerCase() === want);
  if (matches.length > 1) return { outcome: "unresolved", reason: "several_registry_matches" };
  const declared = matches[0]?.fields.get("escalation_repository");
  if (declared === undefined) return { outcome: "none" };
  return isOwnerName(declared) ? { outcome: "named", repository: declared }
    : { outcome: "unresolved", reason: "invalid_escalation_repository" };
}

/** W1-T18390 — true when a live instance files its alerts in `ownerRepo`: the fleet's shared private repository, whose own row names none. */
export function registrySharesRepository(registryText: string, ownerRepo: string): boolean {
  return scanInstances(registryText).some((row) => row.fields.get("retired") !== "true"
    && row.fields.get("escalation_repository")?.toLowerCase() === ownerRepo.toLowerCase());
}
