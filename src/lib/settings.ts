import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";

/**
 * Validate-before-spawn guard for worker settings (WS-0 FIELD FINDING 10a).
 *
 * `claude -p` SILENTLY IGNORES a settings file that fails validation — a typo
 * does not error, it DROPS containment. Worse, the installed SDK's
 * `SandboxSettingsSchema` is `$loose`: it STRIPS unknown keys rather than
 * rejecting them. So validating against the SDK schema alone would NOT catch the
 * exact WS-0 hazard — `allowedDomains` placed at the sandbox root (instead of
 * under `network`) is silently discarded, and the worker runs with no domain
 * allowlist. This guard is therefore deliberately STRICTER than the SDK schema:
 * it rejects any unknown or MISPLACED key with a named error, before spawn.
 *
 * `SANDBOX_KEYS` below is enforced against the installed SDK's live schema by
 * test/settings.test.ts (W1-T2216), which parses `sdk.d.ts` by brace depth (the
 * schema object isn't exported at runtime, and the type-level `keyof
 * SandboxSettings` widens to `string`, so neither mechanical check is
 * available) and FAILS the suite on drift, naming the added/removed keys and
 * the installed SDK version measured. When the platform is bumped (WS-7
 * release watcher), that test goes red until someone re-pins from the schema
 * dump.
 */

const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** Pure guard extracted so the coverage-ratchet's diff check has a unit fixture for both
 *  branches: the installed SDK's `package.json` is never expected to omit `version`, but an
 *  untested throw is exactly the silent-drop shape this task's own guard rejects everywhere
 *  else. Exported for test/settings.test.ts. */
export function assertSdkVersionField(pkg: { version?: unknown }, pkgName: string): string {
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error(`${pkgName} package.json does not declare a version.`);
  }
  return pkg.version;
}

function readInstalledClaudeAgentSdkVersion(): string {
  // `createRequire(...).resolve` rather than `import.meta.resolve`: this module is loaded via
  // tsx's CJS transform (not the ESM loader) on at least one real path — test/review-wires-at-
  // head's spawned probe (`node --import tsx`, requiring src/run-task.ts) — where esbuild's CJS
  // output shims `import.meta.url` but NOT `import.meta.resolve`, throwing "…resolve is not a
  // function" before any test body runs. `createRequire` needs only the shimmed `url`, which
  // survives that transform, and resolves the SAME way under a real ESM load too. The package's
  // own `exports` map does not publish `./package.json` (verified against the installed SDK), so
  // this resolves the package's MAIN entry (as `import.meta.resolve` did before it) and reads
  // `package.json` from that entry's directory, exactly like test/settings.test.ts's own
  // `resolveSdkPackageDir` (W1-T2216).
  const require = createRequire(import.meta.url);
  const entryPath = require.resolve(CLAUDE_AGENT_SDK_PACKAGE);
  const pkgPath = join(dirname(entryPath), "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
  return assertSdkVersionField(pkg, CLAUDE_AGENT_SDK_PACKAGE);
}

export const INSTALLED_CLAUDE_AGENT_SDK_VERSION = readInstalledClaudeAgentSdkVersion();

/** Named error so callers (and tests) can assert the guard fired by type. */
export class WorkerSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerSettingsError";
  }
}

// Verified equal to the installed SandboxSettingsSchema by the bidirectional
// comparison in test/settings.test.ts (W1-T2216), which fails loudly (naming the
// delta) the day this drifts from the live schema.
export const SANDBOX_KEYS = new Set([
  "enabled",
  "failIfUnavailable",
  "autoAllowBashIfSandboxed",
  "allowUnsandboxedCommands",
  "limits",
  "network",
  "filesystem",
  "credentials",
  "ignoreViolations",
  "enableWeakerNestedSandbox",
  "allowNestedUserNamespaces",
  "allowNewRepositories",
  "enableWeakerNetworkIsolation",
  "allowAppleEvents",
  "excludedCommands",
  "allowManagedExcludedCommandsOnly",
  "ripgrep",
  "bwrapPath",
  "socatPath",
]);
const NETWORK_KEYS = new Set([
  "allowedDomains",
  "deniedDomains",
  "allowManagedDomainsOnly",
  "allowUnixSockets",
  "allowAllUnixSockets",
  "allowLocalBinding",
  "allowMachLookup",
  "httpProxyPort",
  "socksProxyPort",
  "tlsTerminate",
]);
const FILESYSTEM_KEYS = new Set([
  "allowWrite",
  "denyWrite",
  "denyRead",
  "allowRead",
  "allowManagedReadPathsOnly",
]);

/**
 * Fleet egress allowlist (W1-T2243). `checkKeys` above pins WHICH settings
 * keys may exist; this pins WHICH domains `sandbox.network.allowedDomains`
 * may name — a value the key check alone never inspects. Every domain the
 * committed template (settings/worker.json) ships today must be a member of
 * this set, so a changed egress list (typo, merge conflict, or an
 * unreviewed add) is refused before any worker spawns, rather than silently
 * widening what the fleet can reach. `api.anthropic.com` is deliberately
 * absent and therefore refused like any other non-member: a worker able to
 * reach the model API directly could route its own inference, bypassing
 * every containment check that assumes a worker's only network access is to
 * source control and package registries. Widening this list is a reviewed
 * code change here, never a template-only edit.
 *
 * W1-T11437 (operator, 2026-11-05: "make sure almost all common sites are on the allowlist so this
 * isn't unnecessarily restrictive"): widened to code hosts, package and container registries, package
 * CDNs, docs and cloud control planes, and Codex writers now egress through this same list. Exact hosts
 * only: the Claude egress owner (worker.ts startWorkerEgressProxy) matches a host set, so each common
 * wildcard is spelled out as the hosts its tooling uses. Two classes
 * stay out pending the operator's explicit call: model APIs (the inference-bypass reason above) and
 * wildcards over user-hosted content (*.amazonaws.com, *.vercel.app, *.windows.net, *.cloudfront.net,
 * *.azure.net, *.googleapis.com), each of which would hand a hijacked turn an attacker-owned sink.
 */
export const ALLOWED_NETWORK_DOMAINS = Object.freeze([
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "registry.npmjs.org",
  "uploads.github.com",
  "gist.github.com",
  "docs.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "avatars.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "pkg-containers.githubusercontent.com",
  "ghcr.io",
  "gitlab.com",
  "bitbucket.org",
  "www.npmjs.com",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  "jsr.io",
  "deno.land",
  "pypi.org",
  "pypi.python.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "repo1.maven.org",
  "repo.maven.apache.org",
  "search.maven.org",
  "rubygems.org",
  "api.nuget.org",
  "www.nuget.org",
  "packagist.org",
  "repo.packagist.org",
  "hex.pm",
  "registry-1.docker.io",
  "auth.docker.io",
  "index.docker.io",
  "production.cloudflare.docker.com",
  "download.docker.com",
  "hub.docker.com",
  "mcr.microsoft.com",
  "quay.io",
  "gcr.io",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "cdnjs.cloudflare.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "developer.mozilla.org",
  "nodejs.org",
  "docs.python.org",
  "docs.npmjs.com",
  "stackoverflow.com",
  "stackexchange.com",
  "superuser.com",
  "serverfault.com",
  "askubuntu.com",
  "unix.stackexchange.com",
  "en.wikipedia.org",
  "www.typescriptlang.org",
  "typescriptlang.org",
  "learn.microsoft.com",
  "docs.microsoft.com",
  "go.dev",
  "pkg.go.dev",
  "doc.rust-lang.org",
  "www.rust-lang.org",
  "static.rust-lang.org",
  "docs.rs",
  "docs.docker.com",
  "developers.cloudflare.com",
  "vercel.com",
  "api.vercel.com",
]);
const ALLOWED_NETWORK_DOMAINS_SET = new Set(ALLOWED_NETWORK_DOMAINS);

/** Where a misplaced key actually belongs — powers a helpful named error. */
function homeOf(key: string): string | null {
  if (NETWORK_KEYS.has(key)) return "network";
  if (FILESYSTEM_KEYS.has(key)) return "filesystem";
  return null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkKeys(obj: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (allowed.has(key)) continue;
    const belongs = homeOf(key);
    if (belongs && path === "sandbox") {
      throw new WorkerSettingsError(
        `sandbox.${key} is not a valid top-level sandbox key; ` +
          `'${key}' belongs under sandbox.${belongs} (silent-drop hazard — WS-0 FF10a, ` +
          `installed SDK ${INSTALLED_CLAUDE_AGENT_SDK_VERSION}).`,
      );
    }
    throw new WorkerSettingsError(
      `unknown key '${key}' in ${path} ` +
        `(installed SDK ${INSTALLED_CLAUDE_AGENT_SDK_VERSION} SandboxSettingsSchema).`,
    );
  }
}

/**
 * Every PreToolUse hook a worker runs must refuse the call when the hook itself fails. Claude Code 2.1.295 added
 * `onFailure`, and Codex reads the same key; without `"block"` a hook that times out, crashes or cannot start lets the
 * call proceed. VERIFIED 2026-12-28 on the pinned CLIs, Claude Code 2.1.354 under `bypassPermissions` and Codex 0.179.0:
 * a read returned the file after a hook timeout and after exit 5, and was refused both times with the field set. File
 * tools run outside the sandbox, so this hook is what keeps them inside the worktree.
 */
function requireHooksThatFailClosed(hooks: unknown): void {
  const groups = isObject(hooks) && Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  groups.forEach((group: unknown, i) => {
    const members = isObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
    members.forEach((hook: unknown, j) => {
      if (isObject(hook) && hook.onFailure === "block") return;
      throw new WorkerSettingsError(
        `hooks.PreToolUse[${i}].hooks[${j}].onFailure must be "block" (otherwise a hook that times out, crashes or is ` +
          "missing lets the tool call through unchecked).",
      );
    });
  });
}

/**
 * Validate a parsed worker-settings object. Throws {@link WorkerSettingsError}
 * with a named, actionable message on the first problem. Returns nothing on
 * success. Callers MUST invoke this before every worker spawn.
 */
export function validateWorkerSettings(settings: unknown): void {
  if (!isObject(settings)) {
    throw new WorkerSettingsError("worker settings must be a JSON object.");
  }
  const sandbox = settings.sandbox;
  if (sandbox === undefined) {
    throw new WorkerSettingsError("worker settings must define `sandbox` (containment is not optional).");
  }
  if (!isObject(sandbox)) {
    throw new WorkerSettingsError("`sandbox` must be an object.");
  }
  checkKeys(sandbox, SANDBOX_KEYS, "sandbox");

  if (sandbox.enabled !== true) {
    throw new WorkerSettingsError("`sandbox.enabled` must be true (workers are never unsandboxed).");
  }
  if (sandbox.failIfUnavailable !== true) {
    throw new WorkerSettingsError(
      "`sandbox.failIfUnavailable` must be true (never silently run unsandboxed).",
    );
  }
  // W1-T6157: the installed SDK defaults this to TRUE, and every worker runs under
  // `bypassPermissions`, which approves the prompt a `dangerouslyDisableSandbox` Bash call
  // would raise — so an ABSENT key lets a worker leave the sandbox, escaping every denyRead,
  // denyWrite and the egress allowlist. Absent is refused exactly like true.
  if (sandbox.allowUnsandboxedCommands !== false) {
    throw new WorkerSettingsError(
      "`sandbox.allowUnsandboxedCommands` must be false (absent defaults to true, which lets a " +
        "worker's dangerouslyDisableSandbox Bash call run outside the sandbox, W1-T6157).",
    );
  }

  requireHooksThatFailClosed(settings.hooks);

  // SDK 0.3.310 added this key; true lets a sandboxed command make its own user namespace, which the SDK says
  // "removes code-execution isolation" (it can then write past denyWrite and plant code that runs outside).
  if (sandbox.allowNestedUserNamespaces === true) {
    throw new WorkerSettingsError(
      "`sandbox.allowNestedUserNamespaces` must not be true (it removes code-execution isolation, so a worker " +
        "could write past denyWrite and plant code that later runs outside the sandbox).",
    );
  }
  // SDK 0.3.346 added this key; true lets a sandboxed command create a git repository, whose hooks and config the
  // sandbox otherwise keeps read-only because git run outside the sandbox executes them.
  if (sandbox.allowNewRepositories === true) {
    throw new WorkerSettingsError(
      "`sandbox.allowNewRepositories` must not be true (a worker could plant git hooks or git config that later " +
        "run outside the sandbox).",
    );
  }

  // SDK 0.3.354 added this key; "network" holds commands only in what reaches the network and leaves files open.
  if (sandbox.limits !== undefined && sandbox.limits !== "all") {
    throw new WorkerSettingsError(
      "`sandbox.limits` must be absent or \"all\" (\"network\" opens the file system to a sandboxed command).",
    );
  }

  if (sandbox.network !== undefined) {
    const network = sandbox.network;
    if (!isObject(network)) throw new WorkerSettingsError("`sandbox.network` must be an object.");
    checkKeys(network, NETWORK_KEYS, "sandbox.network");
    // W1-T16452: this key turns the unix-socket block off on every platform, which reaches the daemon's credential socket.
    if (network.allowAllUnixSockets === true) {
      throw new WorkerSettingsError(
        "`sandbox.network.allowAllUnixSockets` must not be true (it disables the unix socket block on every platform).",
      );
    }
    const sockets = network.allowUnixSockets;
    if (sockets !== undefined && !(Array.isArray(sockets) && sockets.every((path) => typeof path === "string" && isAbsolute(path)))) {
      throw new WorkerSettingsError("`sandbox.network.allowUnixSockets` must be a list of absolute paths.");
    }
    if (Array.isArray(network.allowedDomains)) {
      for (const domain of network.allowedDomains) {
        if (typeof domain === "string" && !ALLOWED_NETWORK_DOMAINS_SET.has(domain)) {
          throw new WorkerSettingsError(
            `sandbox.network.allowedDomains includes '${domain}', which is not in the fleet's ` +
              `pinned egress allowlist (${ALLOWED_NETWORK_DOMAINS.join(", ")}); widening worker ` +
              `egress requires a reviewed change to ALLOWED_NETWORK_DOMAINS in src/lib/settings.ts, ` +
              `not a template-only edit (W1-T2243).`,
          );
        }
      }
    }
  }
  if (sandbox.filesystem !== undefined) {
    if (!isObject(sandbox.filesystem))
      throw new WorkerSettingsError("`sandbox.filesystem` must be an object.");
    checkKeys(sandbox.filesystem, FILESYSTEM_KEYS, "sandbox.filesystem");
  }

  // The bundled CLI splits a compound command and runs the WHOLE of it unsandboxed when ANY part
  // matches an exclusion, so `gh --version && <anything>` rode `gh *` out of the sandbox, and
  // allowUnsandboxedCommands=false does not gate that path. Any entry is an escape, so none is allowed.
  if (
    sandbox.excludedCommands !== undefined &&
    !(Array.isArray(sandbox.excludedCommands) && sandbox.excludedCommands.length === 0)
  ) {
    throw new WorkerSettingsError(
      "`sandbox.excludedCommands` must be absent or empty: the CLI runs a whole compound command " +
        "unsandboxed when any part of it matches an entry.",
    );
  }

  // Zero ask rules is load-bearing (a headless worker would hang on a prompt).
  const permissions = settings.permissions;
  if (isObject(permissions) && Array.isArray(permissions.ask) && permissions.ask.length > 0) {
    throw new WorkerSettingsError(
      "`permissions.ask` must be empty (ask rules prompt even under bypass → headless hang).",
    );
  }
}

/** Read, JSON-parse, and validate a worker-settings file. Returns the parsed object. */
export function validateWorkerSettingsFile(path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new WorkerSettingsError(`worker settings file is not valid JSON (${path}): ${String(err)}`);
  }
  validateWorkerSettings(parsed);
  return parsed as Record<string, unknown>;
}
