import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// A fixed copy of the fleet topology for tests of the TypeScript and shell readers.
export const instanceRegistryFixture = `# Remudero — .remudero/daemon-instances.yaml (dedicated-daemon instance registry)
#
# W1-T3596. \`deploy/recycle-container.sh --instance <name>\` reads this file to derive a recycle
# target's container, state mount, credential mounts and image. Until this file existed the
# \`--instance\` path REFUSED every invocation ("instance registry is not readable"), so the only
# working path was the legacy no-instance one — and that path defaults to \`CONTAINER_NAME\`
# \`remudero-daemon\`, \`STATE_DIR\` \`\${HOME}/rmd-state\` and \`DAEMON_REPO\` \`remudero\`. With three
# daemons live (core, site, console) that default meant an operator intending to recycle the site
# or console daemon would have recycled CORE instead, and against a state directory that is not
# even the core daemon's own (\`rmd-state\`, while core actually runs on \`rmd-state2\`).
#
# MEASURED FROM THE LIVE HOST 2026-09-15, via \`docker inspect\` on each running container — every
# value below is transcribed from a running mount or its \`Config.Cmd\`, never assumed:
#
#   remudero-daemon          --repo remudero          /home/craigoleyagent/rmd-state2
#   remudero-site-daemon     --repo remudero-site     /home/craigoleyagent/rmd-site-state
#   remudero-console-daemon  --repo remudero-console  /mnt/rmd/remudero-console-state
#
# The three credential mounts are SHARED by all three daemons today (\`.claude\`, \`.codex\`,
# \`.config/remudero-container\`). That is the live arrangement, recorded here as fact rather than
# endorsed: an instance that should hold its own provider credentials would declare its own paths
# here, and this file is where that change belongs.
#
# NOTE ON \`core\`: it is declared so that recycling the core daemon is an EXPLICIT act with the same
# shape as the others. Once this file is present, \`recycle-container.sh\` with no \`--instance\`
# REFUSES and names these instances rather than silently defaulting — see that script's own
# no-instance refusal. The registry being absent keeps the legacy default byte-for-byte, so an
# older checkout is unaffected.
#
# W1-T16422 — INSTALL-HOST FIELDS ARE NOT CARRIED HERE: service_user, max_old_space_mb, service_name,
# watchdog_service_name, watchdog_timer_name, launcher_path, revival_log, gh_app_id, gh_app_installation_id
# and gh_app_private_key_path. \`deploy/install-host-units.sh --instance\` reads THIS file by default and
# refuses without them; the operator overlay supplies them: RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml
# (host step, not verified from this checkout).
#
# W1-T4863 — EACH INSTANCE OWNS ITS \`claude_dir\`; THE CREDENTIAL HAS ONE OWNER. D-11 rules nothing
# mutable shared between cells, and three daemons writing one ~/.claude put their transcripts,
# settings and token refreshes in a single directory. \`claude_dir\` is now distinct per instance:
# the \`primary: true\` instance (core) keeps \`/home/craigoleyagent/.claude\` and is the ONE refresher
# of the subscription credential; \`install-host-units.sh --instance <name>\` mounts that owner's
# \`.credentials.json\` READ-ONLY into every other instance's own directory. \`.codex\` and
# \`.config/remudero-container\` stay shared (provider config, not per-run state). The host
# directories \`.claude-site\` and \`.claude-console\` must exist (owned by the service user) before
# the next \`--install\`. NOT measured on the host from this checkout: what each instance writes.
# W1-T6061 (2026-10-06) PUTS SITE AND CONSOLE BACK ON THE OWNER'S claude_dir: recycle-container.sh
# never learned the owner's read-only credential mount, the host never created the two directories,
# and every site and console recycle refused for two days. The split returns with W1-T6095.
#
# W1-T4227 — THE FLEET'S ONE REGISTRY (Account → Project → Repository → Instance). Each instance
# also names its \`project\` (absent means project "default", a standalone repo) and its
# \`github_repo\` (owner/name); \`rmd serve\` reads them through \`parseInstanceRegistry\`
# (src/lib/instance-registry.ts) and serves GET /v1/registry. \`repo:\` keeps its meaning — the
# bare name \`rmd daemon --repo\` is launched with. Both shell readers list \`project\`,
# \`github_repo\` and \`retired\` as known-and-ignored, because they REFUSE any field they do not know.
#
# W1-T4527 — \`primary: true\` marks the ONE live instance that decides a release (operator ruling
# 2026-09-24: core). Exactly one live row may carry it: \`parseInstanceRegistry\` refuses two
# (duplicate_primary), \`requirePrimaryInstance\` refuses none (no_primary), and a retired row's
# \`primary\` is ignored. Both shell readers list it as known-and-ignored. No deploy behavior reads it yet.
# W1-T13498 — \`ops\` (craigoley/remudero-ops) was ONBOARDED IN SHADOW (operator ruling 2026-11-17). \`mode: shadow\`
# (W1-T4265) means a worker opens real pull requests but never arms or merges one. Both shell readers validate
# \`mode\` (shadow|live); an absent mode reads as live.
# W1-T13700 — PROMOTED TO LIVE (operator ruling 2026-11-18: "Yes, go live"). The ops row writes \`mode: live\`
# explicitly. Host step, an operator act after this merges: set the ops row of the host copy
# (/etc/remudero/daemon-instances.yaml) to \`mode: live\`, then relaunch the ops daemon.
# remudero-ops' plan holds core's tasks (\`repo: remudero\`); taskTargetsRepo (src/lib/drain.ts) keeps this
# instance from dispatching them.
# W1-T18240 — a product's alerts are filed in the private repository its row names (\`escalation_repository\`), never in its own,
# which can be public. Both shell readers list the field as known-and-ignored (W1-T18239): a host copy of those scripts from
# before that change refuses it, so a row carries it only once the host has them. core and ops file there already.
instances:
  core:
    repo: remudero
    project: remudero
    github_repo: craigoley/remudero
    primary: true
    container_name: remudero-daemon
    state_dir: /home/craigoleyagent/rmd-state2
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  site:
    repo: remudero-site
    project: remudero
    github_repo: craigoley/remudero-site
    escalation_repository: craigoley/remudero-ops
    container_name: remudero-site-daemon
    state_dir: /home/craigoleyagent/rmd-site-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  console:
    repo: remudero-console
    project: remudero
    github_repo: craigoley/remudero-console
    escalation_repository: craigoley/remudero-ops
    container_name: remudero-console-daemon
    state_dir: /mnt/rmd/remudero-console-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  ops:
    repo: remudero-ops
    project: remudero
    github_repo: craigoley/remudero-ops
    mode: live
    container_name: remudero-ops-daemon
    state_dir: /mnt/rmd/remudero-ops-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  oleyarcade:
    repo: oley-arcade
    project: remudero
    github_repo: craigoley/oley-arcade
    escalation_repository: craigoley/remudero-ops
    # W1-T15682 — PROMOTED TO LIVE (operator ruling 2026-12-02: "yes, switch oleyarcade to live"). Host step, an operator
    # act after this merges: set this row of /etc/remudero/daemon-instances.yaml to \`mode: live\`, then restart the daemon.
    mode: live
    container_name: remudero-oleyarcade-daemon
    state_dir: /mnt/rmd/remudero-oleyarcade-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  wreckterra:
    repo: wreckterra
    project: remudero
    github_repo: craigoley/wreckterra
    escalation_repository: craigoley/remudero-ops
    # W1-T14794 — PROMOTED TO LIVE (operator ruling 2026-11-25: "yes, switch wreckterra to live"). Host step, an operator
    # act after this merges: set this row of /etc/remudero/daemon-instances.yaml to \`mode: live\`, then restart the daemon.
    mode: live
    container_name: remudero-wreckterra-daemon
    state_dir: /mnt/rmd/remudero-wreckterra-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  askthebot:
    repo: askthebot
    project: remudero
    github_repo: craigoley/askthebot
    escalation_repository: craigoley/remudero-ops
    # W1-T17920 — PROMOTED TO LIVE (operator ruling 2026-12-22: the fleet merges askthebot's reviewed PRs "from now on"). Host
    # step, an operator act after this merges: set this row of /etc/remudero/daemon-instances.yaml to \`mode: live\`, then
    # restart the daemon.
    mode: live
    container_name: remudero-askthebot-daemon
    state_dir: /mnt/rmd/remudero-askthebot-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  wordisles:
    repo: v0-word-archipelago
    project: remudero
    github_repo: craigoley/v0-word-archipelago
    escalation_repository: craigoley/remudero-ops
    # W1-T18035 — PROMOTED TO LIVE (operator ruling 2026-12-23: Word Isles goes live). Host step, an operator act after this
    # merges: set this row of /etc/remudero/daemon-instances.yaml to \`mode: live\`, then restart the daemon.
    mode: live
    container_name: remudero-wordisles-daemon
    state_dir: /mnt/rmd/remudero-wordisles-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  wildtrails:
    repo: wild-trails
    project: remudero
    github_repo: craigoley/wild-trails
    escalation_repository: craigoley/remudero-ops
    # W1-T19004 — PROMOTED TO LIVE (operator ruling 2026-12-25). \`remudero-review\` is a required check on the repo's main.
    mode: live
    container_name: remudero-wildtrails-daemon
    state_dir: /mnt/rmd/remudero-wildtrails-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  neondrift:
    repo: neon-drift
    project: remudero
    github_repo: craigoley/neon-drift
    escalation_repository: craigoley/remudero-ops
    # W1-T19542 — PROMOTED TO LIVE (operator ruling 2026-12-28). \`remudero-review\` is a required check on the repo's main.
    mode: live
    container_name: remudero-neondrift-daemon
    state_dir: /mnt/rmd/remudero-neondrift-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
  roguedescent:
    repo: rogue-descent
    project: remudero
    github_repo: craigoley/rogue-descent
    escalation_repository: craigoley/remudero-ops
    # W1-T20091 — PROMOTED TO LIVE (operator ruling 2026-12-30). \`remudero-review\` is a required check on the repo's main.
    mode: live
    container_name: remudero-roguedescent-daemon
    state_dir: /mnt/rmd/remudero-roguedescent-state
    claude_dir: /home/craigoleyagent/.claude
    codex_dir: /home/craigoleyagent/.codex
    container_config_dir: /home/craigoleyagent/.config/remudero-container
    image: synthwatcholey0620.azurecr.io/remudero:latest
`;

export const managedReposFixture = `{
  "repos": [
    "craigoley/remudero-site",
    "craigoley/remudero-console",
    "craigoley/wreckterra",
    "craigoley/oley-arcade",
    "craigoley/askthebot",
    "craigoley/v0-word-archipelago",
    "craigoley/wild-trails",
    "craigoley/neon-drift",
    "craigoley/rogue-descent"
  ]
}
`;

export function registryFixtureCheckout(scope: FixtureScope): { root: string; registryPath: string } {
  const { dir: root } = ownedFixtureDir(scope, "registry-fixtures");
  const config = join(root, ".remudero");
  const registryPath = join(config, "daemon-instances.yaml");
  mkdirSync(config);
  writeFileSync(registryPath, instanceRegistryFixture);
  writeFileSync(join(config, "managed-repos.json"), managedReposFixture);
  return { root, registryPath };
}

/** Some production readers resolve the engine checkout from their own module location. */
export function useRegistryFixtureReads(
  t: TestContext,
  { root, registryPath } = registryFixtureCheckout(t),
  read = fs.readFileSync,
): void {
  const config = join(REPO_ROOT, ".remudero");
  const copies = new Map([
    [join(config, "daemon-instances.yaml"), registryPath],
    [join(config, "managed-repos.json"), join(root, ".remudero", "managed-repos.json")],
  ]);
  const readAsync = fs.promises.readFile;
  const fixtureRead = t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    const [file, options] = args;
    const copy = typeof file === "string" ? copies.get(file) : undefined;
    return read(copy ?? file, options);
  }) as typeof fs.readFileSync);
  const fixtureReadAsync = t.mock.method(fs.promises, "readFile", ((...args: Parameters<typeof readAsync>) => {
    const [file, options] = args;
    const copy = typeof file === "string" ? copies.get(file) : undefined;
    return readAsync(copy ?? file, options);
  }) as typeof readAsync);
  syncBuiltinESMExports();
  t.after(() => {
    fixtureRead.mock.restore();
    fixtureReadAsync.mock.restore();
    syncBuiltinESMExports();
  });
}
