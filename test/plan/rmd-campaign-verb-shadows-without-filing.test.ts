// @source-text-subject: the generated CLI reference and the preservation of the existing dispatch table.
// @census-reads: src/run-task.ts docs/cli-reference.md
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import type { CampaignRecord } from "#src/lib/campaigns.js";
import { FIXTURE_CONFIG_PATH_SEGMENTS } from "#src/lib/config.js";
import { loadPlan } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext) {
  const root = makeTempDir("campaign-cli");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const campaigns = join(checkout, "plan/campaigns");
  mkdirSync(campaigns, { recursive: true });
  mkdirSync(join(checkout, ".remudero"));
  const managedPath = ".remudero/managed-repos.json";
  const managed = JSON.stringify({
    repos: ["craigoley/remudero", "acme/site", "acme/console"],
  });
  writeFileSync(join(checkout, managedPath), managed);
  const overlayPointer = join(checkout, ".remudero/overlay-home.json");
  writeFileSync(overlayPointer, JSON.stringify({ repo: "acme/ops", paths: [managedPath] }));
  const spec = { spec: "Raise coverage.", acceptance: "Coverage increases." };
  const records: CampaignRecord[] = [
    { ...spec, id: "all-repos", selector: {}, optOut: [] },
    {
      ...spec, id: "selected-repos",
      selector: { owners: ["acme"], repos: ["craigoley/remudero", "other/unmanaged"] },
      optOut: ["acme/console"],
    },
  ];
  for (const record of records) writeFileSync(join(campaigns, `${record.id}.yaml`), stringify(record));

  const fixtureHome = join(root, "home");
  const stateRoot = join(root, "instance");
  const config = join(fixtureHome, ...FIXTURE_CONFIG_PATH_SEGMENTS);
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ root: stateRoot, claudeBin: process.execPath }));

  return { checkout, config, fixtureHome, stateRoot, managedPath, managed };
}

async function campaign(t: TestContext, { checkout, fixtureHome, stateRoot }: ReturnType<typeof fixture>, ...args: string[]) {
  // The proof runner also copies this test to the base, where the command module may be absent.
  const { runCampaignVerb } = await import("#src/cli/commands/campaign.js");
  const output: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => { output.push(line); });
  const previousHome = process.env.HOME;
  process.env.HOME = fixtureHome;
  try {
    assert.equal(runCampaignVerb(args, { checkout, stateRoot: () => stateRoot, usage: "rmd campaign <action>" }), 0);
  } finally {
    log.mock.restore();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  return output;
}

test("rmd campaign list prints each loaded campaign with its selected repo count", async (t) => {
  const host = fixture(t);
  assert.deepEqual(await campaign(t, host, "list"), ["all-repos\t3", "selected-repos\t2"]);
  assert.equal(existsSync(host.stateRoot), false);
});

test("rmd campaign shadow prints the digest and files nothing", async (t) => {
  const host = fixture(t);
  const { checkout, stateRoot, managedPath, managed } = host;
  const overlay = join(stateRoot, "repos", "ops", managedPath);
  mkdirSync(dirname(overlay), { recursive: true });
  writeFileSync(overlay, managed);
  writeFileSync(join(checkout, managedPath), '{"repos":[]}');
  const tasks = join(checkout, "plan/tasks.yaml");
  writeFileSync(tasks, "[]\n");
  const before = readdirSync(checkout, { recursive: true }).sort();
  const instanceBefore = readdirSync(stateRoot, { recursive: true });
  const output = await campaign(t, host, "shadow", "selected-repos");
  const digest = [
    "campaign selected-repos (shadow): 2 shard(s) would be filed, 0 filed",
    "  would file selected-repos:craigoley/remudero (profile row)",
    "  would file selected-repos:acme/site (no profile row)",
    "  opted out: acme/console",
  ].join("\n");
  assert.deepEqual(output, [digest]);

  const ledger = "state/ledger.ndjson";
  const rows = readFileSync(join(stateRoot, ledger), "utf8").trimEnd().split("\n");
  assert.equal(rows.length, 1);
  const row = JSON.parse(rows[0]!);
  assert.equal(row.step, "campaign.shadow_pass");
  assert.equal(row.campaign_id, "selected-repos");
  assert.equal(row.filed, 0);
  assert.equal(row.digest, digest);
  assert.deepEqual(readdirSync(stateRoot, { recursive: true }).sort(), [...instanceBefore, "state", ledger].sort());
  assert.equal(readFileSync(overlay, "utf8"), managed);
  assert.deepEqual(readdirSync(checkout, { recursive: true }).sort(), before);
  assert.deepEqual(loadPlan(tasks).tasks, []);
});

test("campaign rejects bad usage, unknown IDs and invalid instance inputs before appending", (t) => {
  const { checkout, config, fixtureHome, stateRoot } = fixture(t);
  function campaign(...args: string[]) {
    const result = spawnSync(join(REPO_ROOT, "bin", "rmd"), ["campaign", ...args, "--repo-root", checkout], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, HOME: fixtureHome, RMD_SELF_SYNC_DONE: "1" },
    });
    assert.ifError(result.error);
    return result;
  }
  const usage = campaign("shadow");
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /rmd campaign <action>/);
  const unknown = campaign("shadow", "unknown");
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.match(unknown.stderr, /unknown campaign: unknown/);
  rmSync(config);
  const missing = campaign("shadow", "selected-repos");
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /rmd campaign: instance config absent/);
  assert.equal(existsSync(config), false);
  writeFileSync(config, "{");
  const corrupt = campaign("shadow", "selected-repos");
  assert.equal(corrupt.status, 1, corrupt.stderr);
  assert.match(corrupt.stderr, /rmd campaign: instance config could not be decoded/);
  assert.equal(existsSync(stateRoot), false);
  assert.equal(existsSync(join(fixtureHome, "Remudero")), false);
});

const registryPath = "src/run-task.ts";
function names(source: string) {
  const block = source.match(/^const COMMANDS: .* = \[\n([\s\S]+?)^\] as const/m);
  assert.ok(block, "found the command table");
  return [...block[1]!.matchAll(/^    name: "([^"]+)",/gm)].map((match) => match[1]);
}

function handlers(source: string) {
  const block = source.match(/^const HANDLERS: .* = new Map.*\[\n([\s\S]+?)^\]\);/m);
  assert.ok(block, "found the handler table");
  return block[1]!.trimEnd().split("\n");
}

const isCampaign = (line: string) => line.startsWith('  ["campaign",');

test("the campaign verb is registered and listed in the regenerated cli reference", () => {
  const source = readFileSync(join(REPO_ROOT, registryPath), "utf8");
  assert.equal(names(source).filter((name) => name === "campaign").length, 1);
  const campaignHandlers = handlers(source).filter(isCampaign);
  assert.equal(campaignHandlers.length, 1);
  assert.match(campaignHandlers[0]!, /runCampaignVerb\(rest,/);
  const reference = readFileSync(join(REPO_ROOT, "docs", "cli-reference.md"), "utf8");
  const section = reference.split("### `rmd campaign`\n")[1]?.split("\n### ")[0];
  assert.ok(section, "the reference has a campaign section");
  for (const invocation of ["rmd campaign <action>", "rmd campaign list", "rmd campaign shadow <id>"]) {
    assert.ok(section.includes(invocation), invocation);
  }
});

test("every verb already in the command table still dispatches to its handler", () => {
  const current = readFileSync(join(REPO_ROOT, registryPath), "utf8");
  assert.equal(names(current).filter((name) => name === "campaign").length, 1);
  assert.equal(handlers(current).filter(isCampaign).length, 1);

  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }).trimEnd();
  const base = git("merge-base", "origin/main", "HEAD");
  const testPath = relative(REPO_ROOT, fileURLToPath(import.meta.url));
  // Compare against the parent of this change while the proof is being added.
  if (git("ls-tree", base, "--", testPath) !== "") return;
  const previous = git("show", `${base}:${registryPath}`);
  assert.deepEqual(names(current).filter((name) => name !== "campaign"), names(previous));
  assert.deepEqual(handlers(current).filter((line) => !isCampaign(line)), handlers(previous));
});
