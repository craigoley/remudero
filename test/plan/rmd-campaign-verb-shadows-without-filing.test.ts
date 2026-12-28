// @source-text-subject: the generated command reference and preservation of the existing handler table.
// @census-reads: src/run-task.ts docs/cli-reference.md
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext) {
  const root = makeTempDir("campaign-cli");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const campaigns = join(checkout, "plan", "campaigns");
  mkdirSync(campaigns, { recursive: true });
  mkdirSync(join(checkout, ".remudero"));
  writeFileSync(join(checkout, ".remudero", "managed-repos.json"), JSON.stringify({
    repos: ["craigoley/remudero", "acme/site", "acme/console"],
  }));
  const base = { spec: "Raise coverage.", acceptance: "Coverage increases." };
  writeFileSync(join(campaigns, "beta.yaml"), stringify({ ...base, id: "beta", selector: {} }));
  writeFileSync(join(campaigns, "alpha.yaml"), stringify({
    ...base, id: "alpha", selector: { owners: ["acme"], repos: ["craigoley/remudero", "other/unmanaged"] },
    optOut: ["acme/console"],
  }));
  const fixtureHome = join(root, "home");
  const instanceRoot = join(root, "instance");
  const config = join(fixtureHome, ".config", "remudero", "config.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ root: instanceRoot, claudeBin: process.execPath }));
  const campaign = (...args: string[]) => {
    const result = spawnSync(join(REPO_ROOT, "bin", "rmd"), ["campaign", ...args, "--repo-root", checkout], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      // Each filed proof can start with a cold loader cache in its private TMPDIR.
      timeout: 120_000,
      env: { ...process.env, HOME: fixtureHome, RMD_SELF_SYNC_DONE: "1" },
    });
    assert.ifError(result.error);
    return result;
  };
  return { campaign, checkout, config, instanceRoot };
}

test("rmd campaign list prints each loaded campaign with its selected repo count", (t) => {
  const { campaign, instanceRoot } = fixture(t);
  const result = campaign("list");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "alpha\t2\nbeta\t3\n");
  assert.equal(existsSync(instanceRoot), false);
});

test("rmd campaign shadow prints the digest and files nothing", (t) => {
  const { campaign, checkout, instanceRoot } = fixture(t);
  const before = readdirSync(checkout, { recursive: true }).sort();
  const result = campaign("shadow", "alpha");
  assert.equal(result.status, 0, result.stderr);
  const digest = [
    "campaign alpha (shadow): 2 shard(s) would be filed, 0 filed",
    "  would file alpha:craigoley/remudero (profile row)",
    "  would file alpha:acme/site (no profile row)",
    "  opted out: acme/console",
  ].join("\n");
  assert.equal(result.stdout, `${digest}\n`);
  const state = join(instanceRoot, "state");
  const rows = readFileSync(join(state, LEDGER_FILENAME), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, "campaign.shadow_pass");
  assert.equal(rows[0].campaign_id, "alpha");
  assert.equal(rows[0].filed, 0);
  assert.equal(rows[0].digest, digest);
  assert.deepEqual(readdirSync(instanceRoot), ["state"]);
  assert.deepEqual(readdirSync(state), [LEDGER_FILENAME]);
  assert.deepEqual(readdirSync(checkout, { recursive: true }).sort(), before);
});

test("campaign refuses invalid invocations and unknown ids before writing the ledger", (t) => {
  const { campaign, config, instanceRoot } = fixture(t);
  for (const args of [["list", "extra"], ["shadow"], ["shadow", "alpha", "extra"]]) {
    const result = campaign(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /usage:\n  rmd campaign <action>/);
  }
  const result = campaign("shadow", "unknown");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /unknown campaign: unknown/);
  writeFileSync(config, "{");
  const corrupt = campaign("shadow", "alpha");
  assert.equal(corrupt.status, 1, corrupt.stderr);
  assert.match(corrupt.stderr, /rmd campaign: instance config could not be decoded/);
  assert.equal(existsSync(instanceRoot), false);
});

test("the campaign verb is registered and listed in the regenerated cli reference", (t) => {
  const { campaign } = fixture(t);
  const help = campaign("--help");
  assert.equal(help.status, 0, help.stderr);
  const syntax = "rmd campaign <action>";
  assert.ok(help.stdout.includes(syntax));
  const reference = readFileSync(join(REPO_ROOT, "docs", "cli-reference.md"), "utf8");
  assert.ok(reference.includes("### `rmd campaign`\n"));
  assert.ok(reference.includes(`\n\`\`\`\n${syntax}\n\`\`\`\n`));
  for (const invocation of ["rmd campaign list", "rmd campaign shadow <id>"]) {
    assert.ok(help.stdout.includes(invocation));
    assert.ok(reference.includes(invocation));
  }
});

test("every verb already in the command table still dispatches to its handler", () => {
  const path = "src/run-task.ts";
  const before = compressionPinBase(path, import.meta.url);
  if (before === undefined) return;
  const after = readFileSync(join(REPO_ROOT, path), "utf8");
  const names = (source: string) => {
    const block = source.match(/^const COMMANDS: .* = \[\n([\s\S]+?)^\] as const/m);
    assert.ok(block, "found the real command specs");
    return [...block[1]!.matchAll(/^    name: "([^"]+)",/gm)].map((match) => match[1]);
  };
  const handlers = (source: string) => {
    const block = source.match(/^const HANDLERS: .* = new Map.*\[\n([\s\S]+?)^\]\);/m);
    assert.ok(block, "found the real dispatch table");
    return block[1]!.trimEnd().split("\n");
  };
  const current = handlers(after);
  const added = current.filter((line) => line.startsWith('  ["campaign",'));
  assert.equal(added.length, 1);
  assert.deepEqual(names(after).filter((name) => name !== "campaign"), names(before));
  assert.deepEqual(current.filter((line) => line !== added[0]), handlers(before));
});
