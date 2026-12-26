/**
 * W1-T15819 — a campaign record fans one spec out into one task per selected managed repo, in shadow first. Each test
 * runs the real resolver, shadow pass and projection over a temporary state root; the shadow pass appends through the
 * real ledger writer.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { campaignProgress } from "#src/lib/campaign-progress.js";
import { campaignShadowPass, loadCampaigns, parseCampaign, resolveCampaignRepos } from "#src/lib/campaigns.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { makeTempDir } from "#src/lib/tmp.js";

const MANAGED = ["acme/site", "acme/console", "beta/game", "beta/arcade"];

/** A state root whose `.remudero/managed-repos.json` lists MANAGED. */
function world() {
  const root = makeTempDir("campaigns");
  mkdirSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(join(root, ".remudero", "managed-repos.json"), JSON.stringify({ repos: MANAGED }));
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const spec = (extra: Record<string, unknown> = {}) => parseCampaign({
  id: "coverage-raise", spec: "Raise the coverage ratchet by one point.", acceptance: "Coverage does not fall.",
  selector: {}, ...extra,
});
const managed = MANAGED.map((m) => { const [owner, repo] = m.split("/"); return { owner, repo }; });
const names = (rs: { owner: string; repo: string }[]) => rs.map((r) => `${r.owner}/${r.repo}`);

function campaignFile(root: string, name: string, input: unknown): string {
  const dir = join(root, "plan", "campaigns");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, typeof input === "string" ? input : stringify(input));
  return path;
}

test("a campaign spec loader reads each plan/campaigns yaml through parseCampaign", () => {
  const w = world();
  try {
    const zulu = spec({ id: "zulu", selector: { owners: ["beta"], repos: ["acme/site"] }, optOut: ["beta/game"] });
    campaignFile(w.root, "zulu.yaml", zulu);
    campaignFile(w.root, "alpha.yaml", "id: alpha\nspec: |\n  First line.\n  Second line.\nacceptance: Keep coverage.\nselector: {}\n");
    campaignFile(w.root, "notes.txt", "not a campaign");
    mkdirSync(join(w.root, "plan", "campaigns", "nested"));
    const before = readdirSync(join(w.root, "plan", "campaigns")).sort();
    assert.deepEqual(loadCampaigns(w.root), [
      { id: "alpha", spec: "First line.\nSecond line.\n", acceptance: "Keep coverage.", selector: {}, optOut: [] },
      zulu,
    ]);
    assert.deepEqual(readdirSync(join(w.root, "plan", "campaigns")).sort(), before);
    assert.deepEqual(readdirSync(w.root).sort(), [".remudero", "plan"]);
    assert.deepEqual(readdirSync(join(w.root, "plan")), ["campaigns"]);
  } finally { w.dispose(); }
});

test("an absent plan/campaigns directory loads as zero campaigns", () => {
  const w = world();
  try {
    assert.deepEqual(loadCampaigns(w.root), []);
    assert.equal(existsSync(join(w.root, "plan")), false);
    mkdirSync(join(w.root, "plan"));
    assert.deepEqual(loadCampaigns(w.root), []);
    writeFileSync(join(w.root, "plan", "campaigns"), "not a directory");
    assert.throws(() => loadCampaigns(w.root), { code: "ENOTDIR" });
    rmSync(join(w.root, "plan", "campaigns"));
    mkdirSync(join(w.root, "plan", "campaigns"));
    assert.deepEqual(loadCampaigns(w.root), []);
  } finally { w.dispose(); }
});

test("a campaign file named differently from its id is refused by name", () => {
  const w = world();
  try {
    const path = campaignFile(w.root, "wrong-name.yaml", spec());
    assert.throws(() => loadCampaigns(w.root), (error: Error) => {
      assert.ok(error.message.includes(path));
      assert.ok(error.message.includes("coverage-raise.yaml"));
      return true;
    });
  } finally { w.dispose(); }
});

test("a malformed or duplicate campaign file throws naming the file", () => {
  const w = world();
  try {
    campaignFile(w.root, "alpha.yaml", spec({ id: "alpha" }));
    const invalid = [
      "id: [unterminated", "id: zulu\nid: zulu", "", "- not-a-record",
      { ...spec({ id: "zulu" }), spec: "" },
      { ...spec({ id: "zulu" }), acceptance: 3 },
      { ...spec({ id: "zulu" }), selector: { repos: ["bad"] } },
      { ...spec({ id: "zulu" }), extra: true },
      spec({ id: "alpha" }),
    ];
    for (const input of invalid) {
      const path = campaignFile(w.root, "zulu.yaml", input);
      assert.throws(() => loadCampaigns(w.root), (error: Error) => {
        assert.ok(error.message.includes(path), error.message);
        assert.ok(error.cause instanceof Error);
        if (typeof input === "object" && !Array.isArray(input) && input.id === "alpha") {
          assert.ok(error.message.includes("duplicate campaign id: alpha"));
        }
        return true;
      });
    }
  } finally { w.dispose(); }
});

test("a campaign record that parsed before still parses to the same value", () => {
  const input = { id: "raise-2", spec: "Raise coverage.", acceptance: "Coverage stays up.", selector: {} };
  assert.deepEqual(parseCampaign(input), { ...input, optOut: [] });
  const explicit = { ...input, selector: { owners: ["acme"], repos: ["beta/game"] }, optOut: ["acme/site"] };
  assert.deepEqual(parseCampaign(explicit), explicit);
  for (const invalid of [
    null, [], {}, { ...input, id: "Bad Id" }, { ...input, id: "" }, { ...input, spec: "" },
    { ...input, acceptance: "" }, { ...input, selector: undefined }, { ...input, selector: { extra: true } },
    { ...input, selector: { owners: [""] } }, { ...input, selector: { repos: ["bad"] } },
    { ...input, optOut: ["bad"] }, { ...input, extra: true },
  ]) assert.throws(() => parseCampaign(invalid));
});

test("W1-T15819: a campaign selector resolves its managed repos minus opt-outs", () => {
  assert.deepEqual(names(resolveCampaignRepos(spec(), managed).repos), MANAGED, "an empty selector selects every managed repo");
  const byOwner = resolveCampaignRepos(spec({ selector: { owners: ["beta"] } }), managed);
  assert.deepEqual(names(byOwner.repos), ["beta/game", "beta/arcade"]);
  const mixed = resolveCampaignRepos(spec({ selector: { owners: ["beta"], repos: ["acme/site", "gamma/unmanaged"] }, optOut: ["beta/arcade"] }), managed);
  assert.deepEqual(names(mixed.repos), ["acme/site", "beta/game"], "an unmanaged listed repo is never selected, an opt-out is removed");
  assert.deepEqual(names(mixed.optedOut), ["beta/arcade"]);
  // An opt-out of a repo the selector never picked removes nothing and is not reported as opted out.
  const stray = resolveCampaignRepos(spec({ selector: { repos: ["acme/site"] }, optOut: ["beta/game"] }), managed);
  assert.deepEqual([names(stray.repos), names(stray.optedOut)], [["acme/site"], []]);
  assert.throws(() => parseCampaign({ id: "Bad Id", spec: "x", acceptance: "y", selector: {} }));
  assert.throws(() => parseCampaign({ id: "ok", spec: "x", acceptance: "y", selector: { repos: ["not-a-repo"] } }));
});

test("W1-T15819: a shadow campaign pass names the shards it would file and files nothing", () => {
  const w = world();
  try {
    const campaign = spec({ selector: { owners: ["acme", "beta"] }, optOut: ["beta/arcade"] });
    const hasProfile = (r: { owner: string; repo: string }) => r.repo === "site";
    const result = campaignShadowPass(campaign, { root: w.root, hasProfile, clock: { now: () => 1_700_000_000_000, date: () => new Date(1_700_000_000_000), iso: () => new Date(1_700_000_000_000).toISOString() } });

    assert.deepEqual(result.shards, [
      { repo: "acme/site", shard: "coverage-raise:acme/site", hasProfile: true },
      { repo: "acme/console", shard: "coverage-raise:acme/console", hasProfile: false },
      { repo: "beta/game", shard: "coverage-raise:beta/game", hasProfile: false },
    ]);
    assert.equal(result.filed, 0);
    assert.deepEqual(result.optedOut, ["beta/arcade"]);
    for (const line of ["would file coverage-raise:acme/site (profile row)", "would file coverage-raise:beta/game (no profile row)", "opted out: beta/arcade"]) {
      assert.ok(result.digest.includes(line), `digest names: ${line}\n${result.digest}`);
    }

    // Exactly one ledger row, carrying the same shards and digest.
    const rows = readFileSync(join(w.root, "state", LEDGER_FILENAME), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].step, "campaign.shadow_pass");
    assert.equal(rows[0].campaign_id, "coverage-raise");
    assert.equal(rows[0].mode, "shadow");
    assert.equal(rows[0].filed, 0);
    assert.deepEqual(rows[0].shards, result.shards);
    assert.equal(rows[0].digest, result.digest);

    // Nothing else was written: no plan shard, branch record or task file under the root.
    assert.deepEqual(readdirSync(w.root).sort(), [".remudero", "state"]);
    assert.deepEqual(readdirSync(join(w.root, "state")), [LEDGER_FILENAME]);
    assert.equal(existsSync(join(w.root, "plan")), false);
  } finally { w.dispose(); }
});

test("W1-T15819: a shadow campaign pass reads the real profile table by default", () => {
  const w = world();
  try {
    writeFileSync(join(w.root, ".remudero", "managed-repos.json"), JSON.stringify({ repos: ["craigoley/remudero", "acme/site"] }));
    const result = campaignShadowPass(spec(), { root: w.root });
    assert.deepEqual(result.shards.map((s) => [s.repo, s.hasProfile]), [["craigoley/remudero", true], ["acme/site", false]]);
  } finally { w.dispose(); }
});

test("W1-T15819: the campaign progress projection reports each repo's state", () => {
  const campaign = spec({ selector: { owners: ["acme", "beta"] }, optOut: ["beta/arcade"] });
  const shard = (repo: string, event: string, extra: Record<string, unknown> = {}) =>
    ({ step: "campaign.shard", campaign_id: "coverage-raise", repo, event, ...extra });

  const before = campaignProgress(campaign, managed, []);
  assert.deepEqual(before.repos.map((r) => [r.repo, r.state]), [["acme/site", "would-file"], ["acme/console", "would-file"], ["beta/game", "would-file"]]);
  assert.equal(before.lastShadowPassAt, undefined);

  const rows = [
    { step: "campaign.shadow_pass", campaign_id: "coverage-raise", ts: "2026-12-09T00:00:00.000Z" },
    shard("acme/site", "filed"),
    shard("acme/site", "pr_open"),
    shard("acme/console", "merged"),
    shard("beta/game", "refused", { reason: "no profile row" }),
    shard("beta/arcade", "merged"), // opted out: never reported
    shard("gamma/other", "merged"), // not selected: never reported
    { step: "campaign.shard", campaign_id: "another-campaign", repo: "acme/console", event: "refused" },
    shard("acme/console", "unknown-event"),
  ];
  const after = campaignProgress(campaign, managed, rows);
  assert.deepEqual(after.repos, [
    { repo: "acme/site", state: "pr-open" },
    { repo: "acme/console", state: "merged" },
    { repo: "beta/game", state: "refused", reason: "no profile row" },
  ]);
  assert.deepEqual(after.counts, { "would-file": 0, filed: 0, "pr-open": 1, merged: 1, refused: 1 });
  assert.equal(after.lastShadowPassAt, "2026-12-09T00:00:00.000Z");

  const filedOnly = campaignProgress(campaign, managed, [shard("acme/site", "filed")]);
  assert.deepEqual(filedOnly.repos[0], { repo: "acme/site", state: "filed" });
  assert.equal(filedOnly.counts["would-file"], 2);
});

/** The §3A metrics, each with its one direction. */
const DELTAS = [
  ["coverage", "up"], ["mutation-score", "up"], ["cyclomatic-complexity", "down"],
  ["duplication", "down"], ["new-cves", "zero"], ["fitness-violations", "zero"],
].map(([metric, direction]) => ({ metric, direction }));

test("a campaign formula naming a metric outside the closed set throws", () => {
  assert.deepEqual(spec({ formula: DELTAS }).formula, DELTAS, "the whole closed set parses");
  for (const metric of ["bundle-size", "Coverage", ""]) {
    assert.throws(() => spec({ formula: [{ metric, direction: "up" }] }), /metric/, metric);
    assert.throws(() => spec({ formula: [...DELTAS, { metric, direction: "up" }] }), /metric/, metric);
  }
});

test("a campaign formula pairs each metric only with its fixed direction", () => {
  for (const { metric, direction } of DELTAS) {
    assert.deepEqual(spec({ formula: [{ metric, direction }] }).formula, [{ metric, direction }]);
    for (const other of ["up", "down", "zero"].filter((d) => d !== direction)) {
      assert.throws(() => spec({ formula: [{ metric, direction: other }] }), /direction/, `${metric} ${other}`);
    }
    assert.throws(() => spec({ formula: [{ metric }] }), /direction/, `${metric} without a direction`);
    assert.throws(() => spec({ formula: [{ metric, direction, target: 1 }] }), /target/, `${metric} with an extra key`);
  }
});

test("an empty campaign formula is refused", () => {
  // Refused for being empty, not because the record has no such key.
  assert.throws(() => spec({ formula: [] }), /"too_small"[^}]*"formula"/);
  assert.throws(() => spec({ formula: null }), /"expected": "array"/);
  const w = world();
  try {
    const path = campaignFile(w.root, "coverage-raise.yaml", { ...spec(), formula: [] });
    assert.throws(() => loadCampaigns(w.root), (error: Error) => error.message.includes(path) && /too_small/.test(error.message));
  } finally { w.dispose(); }
});

test("a campaign record without a formula parses as before", () => {
  const input = { id: "raise-2", spec: "Raise coverage.", acceptance: "Coverage stays up.", selector: {} };
  const parsed = parseCampaign(input);
  assert.deepEqual(parsed, { ...input, optOut: [] });
  assert.equal("formula" in parsed, false, "no formula key is added");
});
