/**
 * test/one-registry-for-the-fleet.test.ts — W1-T4227.
 *
 * `.remudero/daemon-instances.yaml` becomes the fleet's one registry: each instance names its
 * `project` and `github_repo`, `parseInstanceRegistry` validates it, and `GET /v1/registry` serves
 * projects → repos → instances with no path or secret, flagging a host copy that drifted.
 *
 * Every registry here is a temp-file fixture; the one read of the committed registry is DATA (a
 * positive control that the real file parses and carries the project layer), never source text.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "../src/lib/clock.js";
import {
  DEFAULT_PROJECT,
  InstanceRegistryError,
  parseInstanceNames,
  parseInstanceRegistry,
  registryDrift,
  type InstanceRegistryErrorCode,
} from "../src/lib/instance-registry.js";
import { buildRegistryRoute, buildServeRoutes, type RegistryRouteInput, type ServeDeps } from "#src/lib/serve.js";
import { withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { readSelectedInstanceRegistry, registryFileIO, type RegistryFileIO } from "../src/lib/instance-registry-selection.js";
import type { Route } from "../src/lib/service.js";

/** The committed registry's rows up to `end`. The comments above `instances:` are prose, so editing them moves no row's pin. */
const rowsUpTo = (text: string, end: number): string => text.slice(text.indexOf("\ninstances:") + 1, end);

const NOW = Date.parse("2026-09-23T12:00:00.000Z");

/** One instance row in the shell readers' grammar, carrying the private fields the route must hide. */
function row(name: string, fields: Record<string, string>): string {
  const body = {
    state_dir: `/home/operator/${name}-state`,
    container_name: `${name}-daemon`,
    claude_dir: "/home/operator/.claude",
    codex_dir: "/home/operator/.codex",
    container_config_dir: "/home/operator/.config/remudero-container",
    image: "registry.azurecr.io/remudero:latest",
    ...fields,
  };
  return [`  ${name}:`, ...Object.entries(body).map(([k, v]) => `    ${k}: ${v}`)].join("\n");
}

function registry(...rows: string[]): string {
  return ["# fixture registry", "instances:", ...rows, ""].join("\n");
}

const FLEET = registry(
  row("core", { repo: "remudero", project: "remudero", github_repo: "craigoley/remudero" }),
  row("site", { repo: "remudero-site", project: "remudero", github_repo: "craigoley/remudero-site" }),
  row("console", { repo: "remudero-console", project: "remudero", github_repo: "craigoley/remudero-console" }),
  row("trails", { repo: "wild-trails", github_repo: "someone/wild-trails" }),
);

function refusal(text: string): InstanceRegistryErrorCode {
  try {
    parseInstanceRegistry(text);
  } catch (error) {
    // The refusal's CODE is the assertion subject; anything else is a test failure below.
    assert.ok(error instanceof InstanceRegistryError, `expected a named InstanceRegistryError, got ${String(error)}`);
    return error.code;
  }
  assert.fail("expected the registry to be refused");
}

function fixtureDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1t4227-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function invoke(route: Route): Promise<{ status: number; text: string; body: Record<string, unknown> }> {
  let status = 0;
  let text = "";
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string) {
      text += chunk ?? "";
    },
  };
  await route.handler({} as never, res as never, { params: {} });
  return { status, text, body: JSON.parse(text) as Record<string, unknown> };
}

function routeOver(dir: string, repoText: string | undefined, hostText: string | undefined, over: Partial<RegistryRouteInput> = {}): Route {
  const repoRegistryPath = join(dir, "repo-registry.yaml");
  const hostRegistryPath = join(dir, "host-registry.yaml");
  if (repoText !== undefined) writeFileSync(repoRegistryPath, repoText);
  if (hostText !== undefined) writeFileSync(hostRegistryPath, hostText);
  return buildRegistryRoute({ repoRegistryPath, hostRegistryPath, clock: fixedClock(NOW), ...over });
}

test("the registry parser refuses duplicate instance names and live repos", () => {
  const dupName = registry(
    row("core", { github_repo: "craigoley/remudero" }),
    row("core", { github_repo: "craigoley/remudero-site" }),
  );
  assert.equal(refusal(dupName), "duplicate_instance");

  const dupLiveRepo = registry(
    row("core", { github_repo: "craigoley/remudero" }),
    row("core-two", { github_repo: "Craigoley/Remudero" }),
  );
  assert.equal(refusal(dupLiveRepo), "duplicate_live_repo", "repo identity is case-insensitive, as on GitHub");

  // A RETIRED row does not hold the repo: the replacement instance may be live for it.
  const handedOver = registry(
    row("old-core", { github_repo: "craigoley/remudero", retired: "true" }),
    row("core", { github_repo: "craigoley/remudero", retired: "false" }),
  );
  const parsed = parseInstanceRegistry(handedOver);
  assert.deepEqual(
    parsed.instances.map((i) => [i.name, i.live]),
    [["old-core", false], ["core", true]],
  );
});

test("the registry parser names every malformed shape instead of skipping it", () => {
  const cases: Array<[string, InstanceRegistryErrorCode]> = [
    ["servers:\n  core:\n    repo: craigoley/remudero\n", "no_instances_block"],
    ["instances:\n  core:\n      repo: craigoley/remudero\n", "malformed_line"],
    ["instances:\n    repo: craigoley/remudero\n", "malformed_line"],
    ["instances:\n  core:\n    repo: a/b\n    repo: a/c\n", "duplicate_field"],
    ["instances:\n  core:\n    state_dir: /x\n", "missing_repo"],
    ["instances:\n  core:\n    repo: remudero\n", "invalid_repo"],
    ["instances:\n  core:\n    github_repo: a/b\n    project: Not An Id\n", "invalid_project"],
    ["instances:\n  core:\n    github_repo: a/b\n    retired: yes\n", "invalid_retired"],
  ];
  for (const [text, code] of cases) assert.equal(refusal(text), code, text);
  assert.match(
    (() => {
      try {
        parseInstanceRegistry(cases[1][0]);
      } catch (error) {
        // The message is the assertion subject here.
        return String((error as Error).message);
      }
      return "";
    })(),
    /line 3/,
    "a malformed-line refusal names the line",
  );
});

test("the registry parser reads the shell readers' grammar: comments, quotes and sibling blocks", () => {
  const text = [
    "# header",
    "version: 1",
    "instances:",
    "  core:   # the core daemon",
    '    github_repo: "craigoley/remudero"  # quoted',
    "    repo: remudero",
    "other:",
    "  not-an-instance:",
    "    repo: x/y",
    "",
  ].join("\n");
  const parsed = parseInstanceRegistry(text);
  assert.deepEqual(parsed.instances, [{ name: "core", project: DEFAULT_PROJECT, repo: "craigoley/remudero", live: true }]);
  assert.deepEqual(parseInstanceNames(text), ["core"]);
  // A registry that predates github_repo may carry owner/name in repo: itself.
  assert.equal(parseInstanceRegistry("instances:\n  x:\n    repo: a/b\n").instances[0].repo, "a/b");
  assert.deepEqual(parseInstanceRegistry("instances:\n").instances, [], "an empty block is an empty fleet");
});

test("an instance with no project belongs to the default project", () => {
  const parsed = parseInstanceRegistry(FLEET);
  const trails = parsed.instances.find((i) => i.name === "trails");
  assert.equal(trails?.project, "default");
  assert.equal(DEFAULT_PROJECT, "default");
  assert.deepEqual(
    parsed.instances.filter((i) => i.project === "remudero").map((i) => i.name),
    ["core", "site", "console"],
  );
});

test("the registry route lists projects, repos and instances without any path or secret", async (t) => {
  const dir = fixtureDir(t);
  const route = routeOver(dir, FLEET, undefined);
  assert.equal(route.method, "GET");
  assert.equal(route.path, "/v1/registry");
  assert.equal(route.scope, "read");
  const { status, text, body } = await invoke(route);
  assert.equal(status, 200);
  assert.deepEqual(body, {
    projects: [
      {
        id: "remudero",
        repos: [
          { repo: "craigoley/remudero", instances: [{ name: "core", prefix: "/v1/i/core" }] },
          { repo: "craigoley/remudero-site", instances: [{ name: "site", prefix: "/v1/i/site" }] },
          { repo: "craigoley/remudero-console", instances: [{ name: "console", prefix: "/v1/i/console" }] },
        ],
      },
      { id: "default", repos: [{ repo: "someone/wild-trails", instances: [{ name: "trails", prefix: "/v1/i/trails" }] }] },
    ],
    source: "repo",
    generatedAt: "2026-09-23T12:00:00.000Z",
    hostRegistry: "unreadable",
  });
  // The rows carry every one of these; none may reach the wire.
  for (const secretish of ["/home/operator", "state", "daemon", ".claude", ".codex", "azurecr", "image", "token", dir]) {
    assert.ok(!text.includes(secretish), `the body must not carry '${secretish}': ${text}`);
  }
});

test("a retired instance is not served", async (t) => {
  const dir = fixtureDir(t);
  const text = registry(
    row("old", { github_repo: "a/b", retired: "true" }),
    row("new", { github_repo: "a/b" }),
  );
  const { body } = await invoke(routeOver(dir, text, "instances:\n  new:\n    repo: b\n"));
  assert.deepEqual(body.projects, [{ id: "default", repos: [{ repo: "a/b", instances: [{ name: "new", prefix: "/v1/i/new" }] }] }]);
  assert.equal(body.hostRegistry, "in_sync", "a retired row is not expected on the host");
  assert.equal("drift" in body, false);
});

test("a host registry that names a different instance set is reported as drift", async (t) => {
  const dir = fixtureDir(t);
  // The measured host shape: site and console, NOT core — plus one the repo never declared. The
  // host copy predates the project layer, so it carries neither project nor github_repo.
  const host = "instances:\n  site:\n    repo: remudero-site\n  console:\n    repo: remudero-console\n  legacy:\n    repo: old\n";
  const drifted = await invoke(routeOver(dir, FLEET, host));
  assert.equal(drifted.status, 200);
  assert.equal(drifted.body.hostRegistry, "drifted");
  assert.deepEqual(drifted.body.drift, { hostOnly: ["legacy"], repoOnly: ["core", "trails"] });
  assert.ok(Array.isArray(drifted.body.projects), "drift is a note beside the registry, never instead of it");

  const same = "instances:\n  core:\n    repo: remudero\n  site:\n    repo: x\n  console:\n    repo: y\n  trails:\n    repo: z\n";
  const inSync = await invoke(routeOver(fixtureDir(t), FLEET, same));
  assert.equal(inSync.body.hostRegistry, "in_sync");
  assert.equal("drift" in inSync.body, false, "an equal set carries no drift field");

  assert.equal(registryDrift(["a", "b"], ["b", "a"]), undefined);
  assert.deepEqual(registryDrift(["a"], ["b"]), { hostOnly: ["b"], repoOnly: ["a"] });
});

test("an unreadable or malformed host registry is a note, never an error", async (t) => {
  const unreadable = await invoke(routeOver(fixtureDir(t), FLEET, undefined));
  assert.equal(unreadable.status, 200);
  assert.equal(unreadable.body.hostRegistry, "unreadable");
  assert.equal("drift" in unreadable.body, false);

  const malformed = await invoke(routeOver(fixtureDir(t), FLEET, "no instances here\n"));
  assert.equal(malformed.status, 200);
  assert.equal(malformed.body.hostRegistry, "malformed");
  assert.equal("drift" in malformed.body, false);

  // The default host path is the fleet host's /etc copy; wherever this runs it is SOME note.
  const dir = fixtureDir(t);
  writeFileSync(join(dir, "r.yaml"), FLEET);
  const defaulted = await invoke(buildRegistryRoute({ repoRegistryPath: join(dir, "r.yaml") }));
  assert.equal(defaulted.status, 200);
  assert.ok(["in_sync", "drifted", "unreadable", "malformed"].includes(String(defaulted.body.hostRegistry)));
});

test("an unreadable or invalid repo registry is a named 503 that carries no path", async (t) => {
  const dir = fixtureDir(t);
  const missing = await invoke(routeOver(dir, undefined, undefined));
  assert.equal(missing.status, 503);
  assert.deepEqual(missing.body, { error: "registry_unavailable", reason: "unreadable" });
  assert.ok(!missing.text.includes(dir));

  const invalid = await invoke(routeOver(fixtureDir(t), registry(row("a", { github_repo: "x/y" }), row("a", { github_repo: "x/z" })), undefined));
  assert.equal(invalid.status, 503);
  assert.deepEqual(invalid.body, { error: "registry_unavailable", reason: "duplicate_instance" });
});

test("the committed registry parses and puts core, site and console in the remudero project", () => {
  // Positive control on the real file (DATA, not source): the project layer is actually present.
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const parsed = parseInstanceRegistry(text);
  assert.deepEqual(
    parsed.instances.map((i) => [i.name, i.project, i.repo, i.live]),
    [
      ["core", "remudero", "craigoley/remudero", true],
      ["site", "remudero", "craigoley/remudero-site", true],
      ["console", "remudero", "craigoley/remudero-console", true],
      ["ops", "remudero", "craigoley/remudero-ops", true],
      ["oleyarcade", "remudero", "craigoley/oley-arcade", true],
      ["wreckterra", "remudero", "craigoley/wreckterra", true],
      ["askthebot", "remudero", "craigoley/askthebot", true],
      ["wordisles", "remudero", "craigoley/v0-word-archipelago", true],
      ["wildtrails", "remudero", "craigoley/wild-trails", true],
      ["neondrift", "remudero", "craigoley/neon-drift", true],
      ["roguedescent", "remudero", "craigoley/rogue-descent", true],
    ],
  );
});

test("W1-T13700: the committed registry runs remudero-ops live, and every other row stays live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const parsed = parseInstanceRegistry(text);
  assert.deepEqual(
    parsed.instances.map((i) => [i.name, i.mode ?? "live"]),
    // W1-T14552: oleyarcade, added after this ruling, is the one shadow row; the four before it stay live.
    // W1-T14594: wreckterra joins as a second shadow row; W1-T14794 promotes it to live; W1-T15682 promotes oleyarcade.
    // W1-T17648: askthebot joins as a shadow row; W1-T17920 promotes it to live. W1-T17908 adds wordisles as a shadow row;
    // W1-T18035 promotes it to live. W1-T18662 adds wildtrails and neondrift as shadow rows.
    // W1-T19004 promotes wildtrails to live, and W1-T19542 neondrift. W1-T20063 adds roguedescent as a shadow row;
    // W1-T20091 promotes it to live.
    [["core", "live"], ["site", "live"], ["console", "live"], ["ops", "live"], ["oleyarcade", "live"], ["wreckterra", "live"], ["askthebot", "live"], ["wordisles", "live"], ["wildtrails", "live"], ["neondrift", "live"], ["roguedescent", "live"]],
  );
  // The ruling is written out: an absent mode also reads live, so only the ops block's own key tells
  // the promotion from a dropped one.
  const ops = parsed.instances.find((i) => i.name === "ops");
  assert.equal(ops?.mode, "live");
  const block = text.slice(text.indexOf("\n  ops:"));
  assert.match(block, /^ {4}mode: live$/m);
});

test("W1-T14794 the committed registry runs wreckterra live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.equal(parseInstanceRegistry(text).instances.find((i) => i.name === "wreckterra")?.mode, "live");
  // Written out, as the ops row is: an absent mode also reads live, so only the row's own key tells a promotion.
  assert.match(text.slice(text.indexOf("\n  wreckterra:")), /^ {4}mode: live$/m);
});

test("W1-T14794 every other registry row keeps its mode", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.deepEqual(
    parseInstanceRegistry(text).instances.filter((i) => i.name !== "wreckterra").map((i) => [i.name, i.mode ?? "live"]),
    // W1-T15682: oleyarcade has since been promoted to live by operator ruling.
    // W1-T17920: askthebot has since been promoted to live by operator ruling.
    [["core", "live"], ["site", "live"], ["console", "live"], ["ops", "live"], ["oleyarcade", "live"], ["askthebot", "live"], ["wordisles", "live"], ["wildtrails", "live"], ["neondrift", "live"], ["roguedescent", "live"]],
  );
});

test("W1-T15682 the committed registry runs oleyarcade live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.equal(parseInstanceRegistry(text).instances.find((i) => i.name === "oleyarcade")?.mode, "live");
  // Written out, as the ops and wreckterra rows are: an absent mode also reads live, so only the row's own key tells a promotion.
  const row = text.slice(text.indexOf("\n  oleyarcade:"), text.indexOf("\n  wreckterra:"));
  assert.match(row, /^ {4}mode: live$/m);
});

test("W1-T15682 every other registry row keeps its mode", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.deepEqual(
    parseInstanceRegistry(text).instances.filter((i) => i.name !== "oleyarcade").map((i) => [i.name, i.mode ?? "live"]),
    [["core", "live"], ["site", "live"], ["console", "live"], ["ops", "live"], ["wreckterra", "live"], ["askthebot", "live"], ["wordisles", "live"], ["wildtrails", "live"], ["neondrift", "live"], ["roguedescent", "live"]],
  );
  // W1-T18240: each pin of these rows' bytes in this file was renewed when the product rows gained `escalation_repository`.
  // Every row other than oleyarcade is byte-identical: the text before the oleyarcade row, and the wreckterra row up to
  // the askthebot row that W1-T17648 appends after it.
  const head = rowsUpTo(text, text.indexOf("\n  oleyarcade:") + 1);
  const tail = text.slice(text.indexOf("\n  wreckterra:"), text.indexOf("\n  askthebot:") + 1);
  assert.equal(createHash("sha256").update(head).digest("hex"), "8113034e9d3de791fca355aaf17b476ed67fba23b4327fa02776e2a16fbf4f7b");
  assert.equal(createHash("sha256").update(tail).digest("hex"), "37cd6958b92574afdb523252c14af909a7a530237c1023e7dd225c9aa1e2a69e");
});

test("W1-T14594: wreckterra joins in shadow mode and the five rows before it stay byte-identical", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const wreckterra = parseInstanceRegistry(text).instances.find((i) => i.name === "wreckterra");
  // W1-T14794: the row joined in shadow and has since been promoted to live by operator ruling.
  assert.deepEqual([wreckterra?.mode, wreckterra?.project, wreckterra?.repo, wreckterra?.live], ["live", "remudero", "craigoley/wreckterra", true]);
  // The registry as it stood before this row, byte for byte: re-pin it only when an existing row truly changes.
  // W1-T15682: re-pinned for the oleyarcade row's promotion to live; the four rows before it are unchanged.
  const before = rowsUpTo(text, text.indexOf("\n  wreckterra:") + 1);
  assert.equal(createHash("sha256").update(before).digest("hex"), "77dd2d0f9286cd8c464f843cdd825dec7887b2eb0cad5b2d1aaac93eeec47c4f");
});

test("W1-T17648: askthebot joins in shadow mode and every row before it stays byte-identical", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const askthebot = parseInstanceRegistry(text).instances.find((i) => i.name === "askthebot");
  // W1-T17920: the row joined in shadow and has since been promoted to live by operator ruling.
  assert.deepEqual([askthebot?.mode, askthebot?.project, askthebot?.repo, askthebot?.live], ["live", "remudero", "craigoley/askthebot", true]);
  // The registry as it stood before this row, byte for byte: re-pin it only when an existing row truly changes.
  const before = rowsUpTo(text, text.indexOf("\n  askthebot:") + 1);
  assert.equal(createHash("sha256").update(before).digest("hex"), "57eea5986f72e8f8deaa3962bd93ecd739783ab33e3337378ca67b5e70914a9e");
});

test("W1-T17920 the committed registry runs askthebot live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.equal(parseInstanceRegistry(text).instances.find((i) => i.name === "askthebot")?.mode, "live");
  // Written out, as the other promoted rows are: an absent mode also reads live, so only the row's own key tells a promotion.
  const row = text.slice(text.indexOf("\n  askthebot:") + 1).split(/\n(?= {2}\S)/)[0] ?? "";
  assert.match(row, /^ {4}mode: live$/m);
});

test("W1-T17920 every other registry row keeps its mode and its bytes", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const start = text.indexOf("\n  askthebot:") + 1;
  const before = parseInstanceRegistry(text).instances.slice(0, 6);
  assert.deepEqual(
    before.map((i) => [i.name, i.mode ?? "live"]),
    [["core", "live"], ["site", "live"], ["console", "live"], ["ops", "live"], ["oleyarcade", "live"], ["wreckterra", "live"]],
  );
  assert.equal(createHash("sha256").update(rowsUpTo(text, start)).digest("hex"), "57eea5986f72e8f8deaa3962bd93ecd739783ab33e3337378ca67b5e70914a9e");
});

test("W1-T17908: wordisles joins in shadow mode and every row before it stays byte-identical", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const wordisles = parseInstanceRegistry(text).instances.find((i) => i.name === "wordisles");
  // W1-T18035: the row joined in shadow and has since been promoted to live by operator ruling.
  assert.deepEqual([wordisles?.mode, wordisles?.project, wordisles?.repo, wordisles?.live], ["live", "remudero", "craigoley/v0-word-archipelago", true]);
  // The registry as it stood before this row, byte for byte: re-pin it only when an existing row truly changes.
  const before = rowsUpTo(text, text.indexOf("\n  wordisles:") + 1);
  assert.equal(createHash("sha256").update(before).digest("hex"), "b447161151630414d1e5157814de4e7ddcf537e43d8299ca9cafc229d0abe32a");
});

test("W1-T19004 the committed registry runs wildtrails live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.equal(parseInstanceRegistry(text).instances.find((i) => i.name === "wildtrails")?.mode, "live");
  // Written out, as the other promoted rows are: an absent mode also reads live, so only the row's own key tells a promotion.
  const row = text.slice(text.indexOf("\n  wildtrails:") + 1).split(/\n(?= {2}\S)/)[0] ?? "";
  assert.match(row, /^ {4}mode: live$/m);
});

test("W1-T19004 every other registry row keeps its mode and its bytes", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const start = text.indexOf("\n  wildtrails:") + 1;
  assert.ok(start > 0);
  const next = text.slice(start).search(/\n {2}\S/);
  const others = rowsUpTo(text, start) + (next === -1 ? "" : text.slice(start + next + 1));
  assert.equal(createHash("sha256").update(others).digest("hex"), "fdcf2f8bc347be48d58c4c737aaff6d1bbf7d8e80243aa2ebee5d5d42971afc6");
});

test("neondrift live criterion 1: the committed registry runs neondrift live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.equal(parseInstanceRegistry(text).instances.find((i) => i.name === "neondrift")?.mode, "live");
  // Written out, as the other promoted rows are: an absent mode also reads live, so only the row's own key tells a promotion.
  const row = text.slice(text.indexOf("\n  neondrift:") + 1).split(/\n(?= {2}\S)/)[0] ?? "";
  assert.match(row, /^ {4}mode: live$/m);
});

test("neondrift live criterion 2: every other registry row keeps its mode and its bytes", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const start = text.indexOf("\n  neondrift:") + 1;
  assert.ok(start > 0);
  const next = text.slice(start).search(/\n {2}\S/);
  const others = rowsUpTo(text, start) + (next === -1 ? "" : text.slice(start + next + 1));
  assert.equal(createHash("sha256").update(others).digest("hex"), "14ee5e867dff66897150c4905f990b042b6be24fbed22f244dafec6dca32e9b3");
});

test("W1-T18662: wildtrails and neondrift join in shadow mode and every row before them stays byte-identical", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const start = text.indexOf("\n  wildtrails:") + 1;
  assert.ok(start > 0);
  const joined = parseInstanceRegistry(text).instances.filter((i) => i.name === "wildtrails" || i.name === "neondrift");
  assert.deepEqual(joined.map((i) => [i.name, i.mode, i.project, i.repo, i.live]), [
    ["wildtrails", "live", "remudero", "craigoley/wild-trails", true],
    ["neondrift", "live", "remudero", "craigoley/neon-drift", true],
  ]);
  // Written out: an absent mode reads live, so only a row's own key keeps it in shadow. W1-T19004 promoted wildtrails, and W1-T19542 neondrift.
  const end = text.indexOf("\n  roguedescent:") + 1; // the row W1-T20063 added after them
  assert.ok(end > start);
  assert.equal([...text.slice(start, end).matchAll(/^ {4}mode: shadow$/gm)].length, 0);
  // The registry as it stood before these rows, byte for byte: re-pin it only when an existing row truly changes.
  assert.equal(createHash("sha256").update(rowsUpTo(text, start)).digest("hex"), "f2e2ef865bb406a7bda480d1b08e30ab35caa83d961e9fa35ec79dfd8614a3f6");
});

test("W1-T20063: roguedescent joins in shadow mode and every row before it stays byte-identical", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const start = text.indexOf("\n  roguedescent:") + 1;
  assert.ok(start > 0);
  const row = parseInstanceRegistry(text).instances.find((i) => i.name === "roguedescent");
  assert.deepEqual([row?.mode, row?.project, row?.repo, row?.live], ["live", "remudero", "craigoley/rogue-descent", true]);
  // The row joined in shadow; W1-T20091 has since promoted it by operator ruling.
  // The registry as it stood before this row, byte for byte: re-pin it only when an existing row truly changes.
  assert.equal(createHash("sha256").update(rowsUpTo(text, start)).digest("hex"), "f93d8e4073cf472c258855a09bfc606c6a184a6672d830b5cd0439c3113d8ef1");
});

test("rogue descent live criterion 1: the committed registry runs roguedescent live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.equal(parseInstanceRegistry(text).instances.find((i) => i.name === "roguedescent")?.mode, "live");
  // Written out, as the other promoted rows are: an absent mode also reads live, so only the row's own key tells a promotion.
  const row = text.slice(text.indexOf("\n  roguedescent:") + 1).split(/\n(?= {2}\S)/)[0] ?? "";
  assert.match(row, /^ {4}mode: live$/m);
});

test("rogue descent live criterion 2: every other registry row keeps its mode and its bytes", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const start = text.indexOf("\n  roguedescent:") + 1;
  assert.ok(start > 0);
  const next = text.slice(start).search(/\n {2}\S/);
  const others = rowsUpTo(text, start) + (next === -1 ? "" : text.slice(start + next + 1));
  assert.equal(createHash("sha256").update(others).digest("hex"), "f93d8e4073cf472c258855a09bfc606c6a184a6672d830b5cd0439c3113d8ef1");
});

test("W1-T18035 the committed registry runs wordisles live", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  assert.equal(parseInstanceRegistry(text).instances.find((i) => i.name === "wordisles")?.mode, "live");
  // Written out, as the other promoted rows are: an absent mode also reads live, so only the row's own key tells a promotion.
  const row = text.slice(text.indexOf("\n  wordisles:") + 1).split(/\n(?= {2}\S)/)[0] ?? "";
  assert.match(row, /^ {4}mode: live$/m);
});

test("W1-T18035 every other registry row keeps its mode and its bytes", () => {
  const text = readFileSync(join(REPO_ROOT, ".remudero", "daemon-instances.yaml"), "utf8");
  const start = text.indexOf("\n  wordisles:") + 1;
  assert.deepEqual(
    parseInstanceRegistry(text).instances.slice(0, 7).map((i) => [i.name, i.mode ?? "live"]),
    [["core", "live"], ["site", "live"], ["console", "live"], ["ops", "live"], ["oleyarcade", "live"], ["wreckterra", "live"], ["askthebot", "live"]],
  );
  assert.equal(createHash("sha256").update(rowsUpTo(text, start)).digest("hex"), "b447161151630414d1e5157814de4e7ddcf537e43d8299ca9cafc229d0abe32a");
});

// W1-T9435: keep the old parser and route controls above beside the explicit opt-in contract.
test("selected registry precedence never falls back after explicit failure", async (t) => {
  const { readSelectedInstanceRegistry } = await import("../src/lib/instance-registry-selection.js");
  const dir = fixtureDir(t), legacyPath = join(dir, "healthy-legacy.yaml"), selectedPath = join(dir, "selected.yaml");
  writeFileSync(legacyPath, FLEET);
  writeFileSync(selectedPath, registry(row("independent", { github_repo: "someone/independent" })));
  for (const cliPath of ["", "relative.yaml", join(dir, "missing.yaml")]) {
    const result = await readSelectedInstanceRegistry({ cliPath, envPath: selectedPath, configuredPath: legacyPath, legacyPath });
    assert.ok(result.kind === "refused" || result.kind === "unknown", "explicit failure is never absence");
    assert.doesNotMatch(JSON.stringify(result), /craigoley\/remudero/);
  }
  const cli = await readSelectedInstanceRegistry({ cliPath: selectedPath, envPath: legacyPath, legacyPath });
  assert.equal(cli.kind, "ready");
  if (cli.kind === "ready") assert.equal(cli.binding.instances[0].name, "independent");
  const env = await readSelectedInstanceRegistry({ envPath: selectedPath, configuredPath: legacyPath, legacyPath });
  assert.equal(env.kind, "ready");
  if (env.kind === "ready") assert.equal(env.binding.source, "environment");
  assert.equal((await readSelectedInstanceRegistry({ configuredPath: selectedPath, legacyPath })).kind, "ready");
  assert.deepEqual(await readSelectedInstanceRegistry({ legacyPath }), { kind: "legacy" });
});

test("selected registry real reads bound input and name integrity failures", async (t) => {
  const { readSelectedInstanceRegistry } = await import("../src/lib/instance-registry-selection.js");
  const dir = fixtureDir(t), path = join(dir, "selected.yaml");
  writeFileSync(path, FLEET);
  const digest = createHash("sha256").update(FLEET).digest("hex");
  assert.equal((await readSelectedInstanceRegistry({ cliPath: path, expectedDigest: digest })).kind, "ready");
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path, maxBytes: 8 }), { kind: "unknown", reason: "oversized" });
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: dir }), { kind: "unknown", reason: "not_regular" });
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path, expectedDigest: "0".repeat(64) }), { kind: "unknown", reason: "digest_mismatch" });
  const link = join(dir, "link.yaml"); symlinkSync(path, link);
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: link }), { kind: "unknown", reason: "not_regular" });
  writeFileSync(path, "not a registry\n");
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }), { kind: "unknown", reason: "malformed" });
  writeFileSync(path, Buffer.from([0xff, 0xfe]));
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }), { kind: "unknown", reason: "invalid_encoding" });
});

test("selected registry bindings retain immutable identities across revision changes", async (t) => {
  const { readSelectedInstanceRegistry } = await import("../src/lib/instance-registry-selection.js");
  const dir = fixtureDir(t), path = join(dir, "registry.yaml");
  writeFileSync(path, FLEET);
  const input = { cliPath: path, requiredCapabilities: ["identity", "mode", "primary"] };
  const result = await readSelectedInstanceRegistry(input);
  assert.equal(result.kind, "ready");
  if (result.kind !== "ready") return;
  const binding = result.binding, original = JSON.stringify(binding);
  assert.ok(Object.isFrozen(binding) && Object.isFrozen(binding.instances) && Object.isFrozen(binding.instances[0]));
  assert.throws(() => Object.assign(binding.instances[0], { repo: "attacker/retarget" }), TypeError);
  assert.deepEqual(await binding.recheck(), { kind: "unchanged" });
  input.cliPath = join(dir, "new-selection.yaml"); input.requiredCapabilities.push("future-authority");
  const replacement = join(dir, "replacement.yaml");
  writeFileSync(replacement, registry(row("other", { github_repo: "other/independent" })));
  renameSync(replacement, path);
  assert.deepEqual(await binding.recheck(), { kind: "changed" });
  assert.equal(JSON.stringify(binding), original, "recheck never retargets the existing run");
  rmSync(path);
  assert.deepEqual(await binding.recheck(), { kind: "unknown", reason: "missing" });
});

test("selected registry compatibility preserves legacy input and refuses unsupported capabilities", async (t) => {
  const { readSelectedInstanceRegistry } = await import("../src/lib/instance-registry-selection.js");
  const dir = fixtureDir(t), path = join(dir, "registry.yaml");
  writeFileSync(path, "version: 1\n" + registry(row("core", { github_repo: "a/b", mode: "shadow", primary: "true" })));
  for (const contractVersion of [1, 2]) {
    const result = await readSelectedInstanceRegistry({ cliPath: path, contractVersion, requiredCapabilities: ["identity", "mode", "primary"] });
    assert.equal(result.kind, "ready");
    if (result.kind === "ready") assert.deepEqual(result.binding.instances[0], { name: "core", project: "default", repo: "a/b", live: true, mode: "shadow", primary: true });
  }
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path, contractVersion: 3 }), { kind: "refused", reason: "unsupported_contract" });
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path, requiredCapabilities: ["future-authority"] }), { kind: "refused", reason: "unsupported_capability" });
  writeFileSync(path, registry(row("core", { github_repo: "a/b", future_safety_hold: "true" })));
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }), { kind: "refused", reason: "unsupported_field" });
});

test("selected registry public projection grants no private publication permission", async (t) => {
  const { readSelectedInstanceRegistry } = await import("../src/lib/instance-registry-selection.js");
  const dir = fixtureDir(t), path = join(dir, "private-selected.yaml");
  writeFileSync(path, FLEET);
  const result = await readSelectedInstanceRegistry({ cliPath: path });
  assert.equal(result.kind, "ready");
  if (result.kind !== "ready") return;
  assert.equal(result.binding.publicationPermission, "not-granted");
  assert.deepEqual(result.binding.publicProjection().projects[0].repos[0], { repo: "craigoley/remudero", instances: [{ name: "core", prefix: "/v1/i/core" }] });
  const projection = result.binding.publicProjection(); projection.projects.length = 0;
  assert.ok(result.binding.publicProjection().projects.length > 0, "a returned projection is not the bound identity storage");
  for (const bytes of [JSON.stringify(result), JSON.stringify(result.binding.publicProjection())]) {
    assert.ok(!bytes.includes(dir)); assert.ok(!bytes.includes("/home/operator")); assert.ok(!bytes.includes("azurecr"));
  }
});

test("selected registry route refuses selected failure without legacy or cache fallback", async (t) => {
  const dir = fixtureDir(t), missing = join(dir, "missing-selected.yaml");
  const selection = { selectedRegistry: { cliPath: missing } };
  assert.equal((await invoke(routeOver(dir, FLEET, FLEET))).status, 200, "real healthy legacy corpus control");
  const refused = await invoke(routeOver(dir, FLEET, FLEET, selection));
  assert.deepEqual(refused.body, { error: "selected_registry_unavailable", reason: "missing" });
  assert.equal(refused.status, 503);
  const cached = {
    readModel: {
      switches: () => ({ views: { instances: "serve" as const } }),
      body: () => ({ view: "instances", key: "", version: 1, generation: 1, etag: "cached", body: {
        view: "instances", version: 1, generatedAt: fixedClock(NOW).iso(), asOf: null, stale: false, sources: [],
        data: { instances: [{ id: "cached", registered: true, project: "cache", repo: "cache/healthy" }], hostRegistry: "in_sync" },
      } }),
    },
  };
  assert.equal((await invoke(routeOver(dir, undefined, undefined, cached))).status, 200, "actual served cache corpus control");
  assert.deepEqual(await invoke(routeOver(dir, FLEET, FLEET, { ...cached, ...selection })), refused);
  const path = join(dir, "selected.yaml"); writeFileSync(path, FLEET);
  const selected = await invoke(routeOver(dir, undefined, undefined, { ...cached, selectedRegistry: { cliPath: path } }));
  assert.equal(selected.status, 200); assert.equal(selected.body.source, "selected");
  assert.equal(selected.body.publicationPermission, "not-granted"); assert.ok(!selected.text.includes(dir));
});

function memoryRegistryIO(text: string): RegistryFileIO {
  const bytes = Buffer.from(text);
  const s = { regular: true, size: bytes.length, dev: 1, ino: 7, mtimeMs: 8, ctimeMs: 9 };
  return {
    lstat: async () => ({ ...s }),
    open: async () => ({
      stat: async () => ({ ...s }),
      read: async (buffer, offset, length, position) => bytes.copy(buffer, offset, position, position + length),
      close: async () => {},
    }),
  };
}

test("selected registry read catches preserve each unknown outcome and close owned handles", async () => {
  const path = "/private/fixture/selected.yaml";
  const unknown = (reason: string) => ({ kind: "unknown", reason });
  const failure = () => { throw new Error("unreadable /private/fixture/secret-path"); };
  for (const phase of ["lstat", "open", "stat", "read", "close"] as const) {
    const base = memoryRegistryIO(FLEET); let closed = 0;
    const io: RegistryFileIO = {
      lstat: phase === "lstat" ? async () => failure() : base.lstat,
      open: async (p) => {
        if (phase === "open") return failure();
        const handle = await base.open(p);
        return {
          stat: phase === "stat" ? async () => failure() : handle.stat,
          read: phase === "read" ? async () => failure() : handle.read,
          close: async () => { closed++; if (phase === "close") failure(); },
        };
      },
    };
    const result = await readSelectedInstanceRegistry({ cliPath: path }, io);
    assert.deepEqual(result, unknown(phase + "_failed"));
    assert.equal(closed, phase === "lstat" || phase === "open" ? 0 : 1);
    assert.ok(!JSON.stringify(result).includes(path));
  }
});

test("selected registry growth is allocation bounded and replacement is not a current binding", async () => {
  const path = "/private/fixture/selected.yaml", base = memoryRegistryIO(FLEET);
  const zeroSize = { regular: true, size: 0, dev: 1, ino: 7, mtimeMs: 8, ctimeMs: 9 };
  let allocated = 0;
  const growing: RegistryFileIO = {
    lstat: async () => zeroSize,
    open: async (p) => {
      const handle = await base.open(p);
      return { ...handle, stat: async () => zeroSize, read: async (buffer, offset, length, position) => {
        allocated = Math.max(allocated, buffer.length); return handle.read(buffer, offset, length, position);
      } };
    },
  };
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path, maxBytes: 32 }, growing), { kind: "unknown", reason: "oversized" });
  assert.equal(allocated, 33, "stat size zero did not authorize an unbounded allocation");
  for (const n of [-1, NaN, 999999]) {
    const invalidCount: RegistryFileIO = { ...base, open: async (p) => ({ ...await base.open(p), read: async () => n }) };
    assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }, invalidCount), { kind: "unknown", reason: "read_failed" });
  }
  const truncated: RegistryFileIO = { ...base, open: async (p) => ({ ...await base.open(p), read: async () => 0 }) };
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }, truncated), { kind: "unknown", reason: "revision_changed" });
  let seen = 0;
  const replaced: RegistryFileIO = { ...base, lstat: async (p) => ({ ...await base.lstat(p), ino: seen++ === 0 ? 7 : 77 }) };
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }, replaced), { kind: "unknown", reason: "revision_changed" });
  const openRace: RegistryFileIO = { ...base, open: async (p) => ({ ...await base.open(p), stat: async () => ({ ...await base.lstat(p), ino: 88 }) }) };
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }, openRace), { kind: "unknown", reason: "revision_changed" });
  const becameDirectory: RegistryFileIO = { ...base, open: async (p) => ({ ...await base.open(p), stat: async () => ({ ...await base.lstat(p), regular: false }) }) };
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }, becameDirectory), { kind: "unknown", reason: "not_regular" });
  const invalidSize: RegistryFileIO = { ...base, lstat: async (p) => ({ ...await base.lstat(p), size: NaN }) };
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }, invalidSize), { kind: "unknown", reason: "oversized" });
});

test("selected registry cancellation bounds waiting without claiming OS cancellation", async () => {
  const path = "/private/fixture/selected.yaml", base = memoryRegistryIO(FLEET);
  const already = new AbortController(); already.abort(); let opened = 0;
  const counted: RegistryFileIO = { ...base, open: async (p) => { opened++; return base.open(p); } };
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path, signal: already.signal }, counted), { kind: "unknown", reason: "cancelled" });
  assert.equal(opened, 0);
  for (const timedOut of [false, true]) {
    let release!: () => void, entered!: () => void, closed!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const closeDone = new Promise<void>(resolve => { closed = resolve; });
    const io: RegistryFileIO = { ...base, open: async (p) => {
      const handle = await base.open(p);
      return { ...handle, read: async (...args) => { entered(); await pending; return handle.read(...args); }, close: async () => { closed(); } };
    } };
    const controller = new AbortController();
    const reading = readSelectedInstanceRegistry({ cliPath: path, timeoutMs: timedOut ? 5 : 1000, signal: controller.signal }, io);
    await started;
    await new Promise<void>(resolve => setImmediate(resolve));
    if (!timedOut) controller.abort();
    assert.deepEqual(await reading, { kind: "unknown", reason: timedOut ? "timeout" : "cancelled" });
    release(); await closeDone;
  }
});

test("selected registry invalid inputs and future safety fields refuse before authority", async (t) => {
  let reads = 0; const base = memoryRegistryIO(FLEET);
  const counted: RegistryFileIO = { ...base, lstat: async (p) => { reads++; return base.lstat(p); } };
  for (const over of [{ maxBytes: 0 }, { maxBytes: 256 * 1024 + 1 }, { timeoutMs: 0 }, { timeoutMs: 10001 }]) {
    assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: "/private/fixture/selected.yaml", ...over }, counted), { kind: "refused", reason: "invalid_bounds" });
  }
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: "/private/fixture/selected.yaml", expectedDigest: "secret-path-is-not-a-digest" }, counted), { kind: "refused", reason: "invalid_digest" });
  assert.equal(reads, 0);
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: "bad\0path" }, counted), { kind: "refused", reason: "invalid_path" });
  assert.deepEqual(await readSelectedInstanceRegistry({ envPath: "", configuredPath: "/private/fixture/selected.yaml" }, counted), { kind: "refused", reason: "invalid_path" });
  assert.equal(reads, 0);
  const dir = fixtureDir(t), path = join(dir, "registry.yaml");
  writeFileSync(path, "# comment\n\n" + FLEET + "future_safety_hold: true\n");
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }), { kind: "refused", reason: "unsupported_field" });
  writeFileSync(path, FLEET.replace("/home/operator", "/home/operator\0hidden"));
  assert.deepEqual(await readSelectedInstanceRegistry({ cliPath: path }), { kind: "unknown", reason: "invalid_encoding" });
});

test("selected registry route snapshots explicit input and preserves true absence", async (t) => {
  const dir = fixtureDir(t), path = join(dir, "selected.yaml"); writeFileSync(path, FLEET);
  const input = { cliPath: path, requiredCapabilities: ["identity"] };
  const route = routeOver(dir, undefined, undefined, { selectedRegistry: input });
  input.cliPath = join(dir, "missing.yaml"); input.requiredCapabilities.push("future-authority");
  assert.equal((await invoke(route)).status, 200, "caller mutation cannot retarget the constructed route");
  const legacy = await invoke(routeOver(dir, FLEET, FLEET));
  assert.deepEqual(await invoke(routeOver(dir, FLEET, FLEET, { selectedRegistry: {} })), legacy);
  assert.equal(legacy.body.source, "repo");
  const initial = await readSelectedInstanceRegistry({ cliPath: path }); assert.equal(initial.kind, "ready");
  if (initial.kind !== "ready") return;
  writeFileSync(path, FLEET + "future_safety_hold: true\n");
  assert.deepEqual(await initial.binding.recheck(), { kind: "refused", reason: "unsupported_field" });
});

test("selected runtime registry route retains its invocation and rechecks before each public read", async (t) => {
  const dir = fixtureDir(t), path = join(dir, "selected-runtime.yaml"), other = join(dir, "other-runtime.yaml");
  writeFileSync(path, registry(row("private", { github_repo: "selected/project", mode: "shadow" })));
  writeFileSync(other, registry(row("private", { github_repo: "other/project", mode: "shadow" })));
  const legacy = await invoke(routeOver(dir, FLEET, FLEET));
  assert.equal(legacy.body.source, "repo", "healthy absent selection keeps the legacy route");
  assert.deepEqual(await withInstanceRegistryRuntime(() => invoke(routeOver(dir, FLEET, FLEET)), {}), legacy);
  let retained!: Route;
  await withInstanceRegistryRuntime(async () => {
    retained = routeOver(dir, FLEET, FLEET);
    const selected = await invoke(retained);
    assert.equal(selected.status, 200);
    assert.equal(selected.body.source, "selected");
    assert.equal(selected.body.publicationPermission, "not-granted");
    assert.match(selected.text, /selected\/project/);
    for (const privateValue of [dir, "/home/operator", "azurecr", "mode", "image"]) {
      assert.equal(selected.text.includes(privateValue), false, privateValue);
    }
    assert.deepEqual(await withInstanceRegistryRuntime(() => invoke(retained), { envPath: other }), selected,
      "a different same-named instance cannot retarget a captured route");
    const replacement = join(dir, "replacement-runtime.yaml");
    writeFileSync(replacement, readFileSync(path));
    renameSync(replacement, path);
    const revised = await invoke(retained);
    assert.equal(revised.status, 503, "equal bytes at another inode cannot use the prior binding");
    assert.deepEqual(revised.body, { error: "selected_registry_unavailable", reason: "revision_changed" });
    rmSync(path);
    const missing = await invoke(retained);
    assert.equal(missing.status, 503);
    assert.deepEqual(missing.body, { error: "selected_registry_unavailable", reason: "missing" });
    assert.equal(missing.text.includes(dir), false);
  }, { envPath: path });
  assert.deepEqual((await invoke(retained)).body,
    { error: "selected_registry_unavailable", reason: "invocation_closed" },
    "a completed invocation cannot lend authority to an escaped route");
});

function lifecycleRow(root: string): string {
  return registry(row("widgets", {
    repo: "widgets", github_repo: "acme/widgets", project: "fixture", retired: "false", mode: "shadow", primary: "false",
    state_dir: join(root, "private-state"), container_name: "fixture-widgets", service_user: "fixture-user",
    image: "registry.example.invalid/widgets:fixture", max_old_space_mb: "1024",
    service_name: "widgets.service", watchdog_service_name: "widgets-watchdog.service", watchdog_timer_name: "widgets-watchdog.timer",
    launcher_path: join(root, "private-launcher"), revival_log: join(root, "private-revivals"),
    gh_app_id: "101", gh_app_installation_id: "202", gh_app_private_key_path: "/run/fixture/container-app.pem",
    gh_app_private_key_host_path: join(root, "private-host-app.pem"), claude_dir: join(root, "private-claude"),
    codex_dir: join(root, "private-codex"), container_config_dir: join(root, "private-config"),
  }));
}

test("selected registry reads full lifecycle fields without reading credentials", async (t) => {
  const dir = fixtureDir(t), path = join(dir, "registry.yaml"), text = lifecycleRow(dir);
  writeFileSync(join(dir, "private-host-app.pem"), "fixture-key-bytes-must-not-be-read");
  writeFileSync(path, text);
  const actualDefault = await readSelectedInstanceRegistry({ cliPath: path });
  assert.equal(actualDefault.kind, "ready", "the real default accepts existing lifecycle data");
  const paths: string[] = [];
  const observe = (p: string) => { paths.push(p); assert.equal(p, path, "only the registry may be opened or statted"); };
  const realIO: RegistryFileIO = {
    lstat: async (p) => { observe(p); return registryFileIO.lstat(p); },
    open: async (p) => { observe(p); return registryFileIO.open(p); },
  };
  const result = await readSelectedInstanceRegistry({ cliPath: path }, realIO);
  assert.equal(result.kind, "ready"); assert.ok(paths.length >= 3);
  if (result.kind !== "ready") return;
  assert.equal(result.binding.digest, createHash("sha256").update(text).digest("hex"));
  assert.deepEqual(result.binding.instances, [{ name: "widgets", project: "fixture", repo: "acme/widgets", live: true, mode: "shadow", primary: false }]);
});

/** Assemble the production table, with no selected-registry route dependency injected. */
function assembledRegistryRoute(root: string): Route {
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(root, "plan"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson"), planPath = join(root, "plan", "tasks.yaml");
  writeFileSync(ledgerPath, "");
  writeFileSync(planPath, "[]\n");
  const github = fakeGitHub();
  const deps: ServeDeps = {
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github,
      ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath, issues: { close: () => {} }, fleetControlRoot: root, questionsRoot: root,
    tokens: { read: "fixture-read", write: "fixture-write" }, githubAppRefresh: { env: {} }, log: () => {},
  };
  const route = buildServeRoutes(deps).find(r => r.method === "GET" && r.path === "/v1/registry");
  assert.ok(route, "real serve assembly must mount the registry reader");
  return route;
}

test("private registry selection reaches real host and daemon readers: serve default assembly", async t => {
  const root = fixtureDir(t), selected = join(root, "private-selected.yaml");
  mkdirSync(join(root, ".remudero"));
  writeFileSync(join(root, ".remudero", "daemon-instances.yaml"), FLEET);
  writeFileSync(selected, registry(row("selected-only", { github_repo: "owner/private", project: "private", mode: "shadow" })));
  const legacy = await invoke(assembledRegistryRoute(root));
  assert.equal(legacy.status, 200);
  assert.ok(legacy.text.includes("craigoley/remudero"), "unselected default is the legacy positive control");
  await withInstanceRegistryRuntime(async () => {
    const route = assembledRegistryRoute(root), first = await invoke(route);
    assert.equal(first.status, 200);
    assert.equal(first.body.source, "selected");
    assert.equal(first.body.publicationPermission, "not-granted");
    assert.ok(first.text.includes("owner/private"));
    assert.equal(first.text.includes("craigoley/remudero"), false);
    assert.equal(first.text.includes("/home/operator"), false);
    assert.equal(first.text.includes(selected), false);
  }, { envPath: selected });
});

test("private registry selection preserves legacy and refuses unknown selected inputs: serve binding", async t => {
  const root = fixtureDir(t), selected = join(root, "private-selected.yaml");
  mkdirSync(join(root, ".remudero"));
  writeFileSync(join(root, ".remudero", "daemon-instances.yaml"), FLEET);
  const text = registry(row("selected-only", { github_repo: "owner/private", mode: "shadow" }));
  for (const change of ["same-byte-replacement", "changed", "missing", "symlink", "closed"]) {
    rmSync(selected, { force: true });
    writeFileSync(selected, text);
    let route: Route | undefined;
    await withInstanceRegistryRuntime(async () => {
      route = assembledRegistryRoute(root);
      assert.equal((await invoke(route)).status, 200);
      if (change === "closed") return;
      renameSync(selected, selected + ".original");
      if (change === "same-byte-replacement") writeFileSync(selected, text);
      if (change === "changed") writeFileSync(selected, FLEET);
      if (change === "symlink") symlinkSync(selected + ".original", selected);
      const refused = await invoke(route);
      assert.equal(refused.status, 503, change);
      assert.equal(refused.body.error, "selected_registry_unavailable");
      assert.equal(refused.text.includes(root), false);
      assert.equal(refused.text.includes("craigoley/remudero"), false, "never use healthy legacy/cache evidence");
    }, { envPath: selected });
    assert.ok(route);
    const closed = await invoke(route);
    assert.equal(closed.status, 503, "a captured route cannot fall back after its invocation closes");
    assert.equal(closed.body.reason, "invocation_closed");
  }
});
