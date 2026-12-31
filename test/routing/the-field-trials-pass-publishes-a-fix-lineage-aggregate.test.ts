import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deriveFixLineageInput, revealsWithheldCases, SITE_FIX_LINEAGE_FILE } from "#src/lib/field-trials-fix-lineage.js";
import { fixLineageSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { SITE_CONSENTED_DATA_BRANCH, siteImportBranchFor, syncFieldNoteSiteImport } from "#src/lib/field-trials-site-import.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Row = Record<string, unknown>;
const at = "2026-12-20T12:00:00.000Z";
function ledger(): Row[] {
  return Array.from({ length: 12 }, (_, i) => [
    ...["A", "B", "C", "D"].map(arm => ({ step: "fix.lineage_replay", ts: at, arm, case_key: `private-case-${i}`, run_id: "private-run",
      fixer_model: arm === "D" ? "gpt-5" : "claude-sonnet-4", fixer_provider: arm === "D" ? "codex" : "claude",
      shadow_verdict: arm === "A" || i < 6 ? "pass" : "fail", skipped_reason: null,
      regressed_criteria: i === 0 ? [1] : [], tokens: { input: 100 + i, output: 999 }, wall_ms: 60_000 * (i + 1), notional_cost_usd: 0.5 * (i + 1),
      pr_url: `https://github.com/private/repo/pull/${i}`, head_sha: "private-head", task_id: "private-task",
      branch: "private-branch", session_id: "private-session", prompt: "private-prompt", reason: "private-review-reason" })),
    { step: "fix.lineage_replay.case", case_key: `private-case-${i}`, run_id: "private-run", ts: at },
  ]).flat();
}
function derived(lines = ledger()) {
  const result = deriveFixLineageInput(lines);
  if (result.state !== "derived") assert.fail(result.reason);
  return result;
}

test("field-trials fix-lineage: the derivation writes per-arm rows and per-pair paired counts with a McNemar p-value", () => {
  const { input } = derived();
  assert.equal(input.asOf, at);
  assert.deepEqual(input.rows[0], { arm: "fresh", fixerModel: "claude-sonnet-4", cases: 12, passes: 12,
    medianUsd: 3.25, medianMinutes: 6.5 });
  assert.equal(input.rows.length, 4);
  const secondModel = ledger().map(r => ({ ...r, case_key: `${r.case_key}-second-model`, fixer_model: "another-fixer" }));
  const models = derived([...ledger(), ...secondModel]).input.rows.filter(r => r.arm === "fresh");
  assert.deepEqual(models.map(r => [r.fixerModel, r.cases]), [["another-fixer", 12], ["claude-sonnet-4", 12]]);
  assert.equal(input.pairs.length, 6);
  assert.ok(Math.abs(input.pairs[0]!.mcnemarP - 0.03125) < 1e-12);
  assert.deepEqual({ ...input.pairs[0], mcnemarP: 0.03125 }, { armA: "fresh", armB: "fresh-notes", bothPass: 6,
    bothFail: 0, onlyA: 6, onlyB: 0, mcnemarP: 0.03125 });
  const swapped = ledger().map(r => r.arm === "A" ? { ...r, shadow_verdict: "fail" } : r);
  assert.equal(derived(swapped).input.pairs[0]!.onlyB, 6);
  assert.equal(derived([...ledger(), ...ledger()]).input.rows[0]!.cases, 12);
  assert.equal(deriveFixLineageInput(ledger().filter(r => r.step !== "fix.lineage_replay.case")).state, "withheld");
});

test("field-trials fix-lineage: skipped arms are counted per reason and never folded into another arm", () => {
  const lines = ledger().map(r => r.arm === "C" ? { ...r, skipped_reason: "builder-transcript-absent", shadow_verdict: null }
    : r.arm === "D" ? { ...r, skipped_reason: "fix-attempt: private-error-details", shadow_verdict: null } : r);
  const { input } = derived(lines);
  assert.deepEqual(input.rows.map(r => r.arm), ["fresh", "fresh-notes"]);
  assert.deepEqual(input.skipped, [{ arm: "fork", reason: "builder-transcript-absent", count: 12 },
    { arm: "other-lab", reason: "fix-attempt", count: 12 }]);
  assert.equal(input.pairs.length, 1);
  const thin = lines.filter(r => r.arm !== "C" || !String(r.case_key).endsWith("-0") && !String(r.case_key).endsWith("-1") && !String(r.case_key).endsWith("-2"));
  assert.deepEqual(derived(thin).input.skipped, []);
  const missing = ledger().map(r => ({ ...r, notional_cost_usd: null, wall_ms: null }));
  assert.equal(derived(missing).input.rows[0]!.medianUsd, null);
  assert.equal(derived(missing).input.rows[0]!.medianMinutes, null);
});

test("field-trials fix-lineage: no identifier or text enters the file and a row under 10 cases is withheld", async t => {
  const lines = ledger().filter(r => !(r.arm === "D" && Number(String(r.case_key).split("-").at(-1)) >= 9));
  const result = derived(lines);
  assert.deepEqual(result.input.rows.map(r => r.arm), ["fresh", "fresh-notes", "fork"]);
  assert.ok(result.input.pairs.every(p => p.armA !== "other-lab" && p.armB !== "other-lab"));
  assert.ok(!JSON.stringify(result.input).includes("private"));
  assert.equal(deriveFixLineageInput(lines.filter(r => Number(String(r.case_key).split("-").at(-1)) < 9)).state, "withheld");
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "ledger.ndjson"), ledger().map(r => JSON.stringify(r)).join("\n") + "\n");
  const consent: FieldTrialsConsent = { version: "field-trials-consent-v1", repos: [
    { repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-core" }] };
  const sources = [{ label: "core", repo: "craigoley/remudero", dir: repo.dir }];
  assert.deepEqual((await fixLineageSource({ sources, consent })).derivation, derived());
  assert.equal((await fixLineageSource({ sources, consent: { ...consent, repos: [] } })).derivation.state, "withheld");
});

test("field-trials fix-lineage: the site import stages the file and an unchanged artifact opens nothing", async t => {
  const site = gitRepo({ scope: t });
  mkdirSync(join(site.dir, "data"));
  writeFileSync(join(site.dir, "data/model-field-note-history.json"), '{"releases":[]}');
  site.git("add", "-A"); site.git("commit", "-qm", "site data");
  let content = "", opened = 0;
  let expectedFiles = [SITE_FIX_LINEAGE_FILE];
  const fetch: GhApiFetcher = args => {
    const path = args[3] ?? args[1]!;
    if (args.includes("--input")) {
      const body = JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8"));
      if (path.endsWith("/git/trees")) { assert.deepEqual(body.tree.map((r: Row) => r.path), expectedFiles); content = body.tree.find((r: Row) => r.path === SITE_FIX_LINEAGE_FILE).content; return { sha: "tree" }; }
      return { sha: "commit" };
    }
    if (path.includes("/git/refs")) { assert.ok(path.includes(SITE_CONSENTED_DATA_BRANCH)); return {}; }
    if (args[1]!.includes("/pulls?head=")) return [];
    if (path.endsWith("/pulls")) { opened++; return { number: 1, html_url: "https://github.com/site/pull/1" }; }
    throw new Error(args.join(" "));
  };
  const input = { workRoot: join(site.dir, "scratch"), nowIso: at,
    exportCandidate: () => ({ state: "withheld" as const, reason: "no-note" }),
    fixLineage: { derivation: derived(), receipts: ["owner-2026-10-27-core"] } };
  const deps = { siteUrl: pathToFileURL(site.dir).href, fetch, writeProof: async () => ({ ok: true as const }) };
  const first = await syncFieldNoteSiteImport(input, deps);
  assert.equal(first.state, "staged", JSON.stringify(first));
  assert.deepEqual(JSON.parse(content), { schema: "fix-lineage-v1", consent: { by: "owner", at: JSON.parse(content).consent.at },
    ...derived().input });
  assert.equal(opened, 1);
  writeFileSync(join(site.dir, SITE_FIX_LINEAGE_FILE), content);
  site.git("add", SITE_FIX_LINEAGE_FILE); site.git("commit", "-qm", "published data");
  const same = await syncFieldNoteSiteImport(input, deps);
  assert.equal(same.state, "withheld", JSON.stringify(same));
  assert.equal(opened, 1);
  mkdirSync(join(site.dir, "scripts"));
  writeFileSync(join(site.dir, "scripts/import-model-field-note.mjs"), `import { writeFileSync } from "node:fs";
const [flag, candidate, summary] = process.argv.slice(2);
if (flag !== "--daily-stage") process.exit(2);
writeFileSync("data/model-field-note.json", "{}\\n");
writeFileSync(summary, "daily field note\\n");
console.log(JSON.stringify({ outcome: "staged" }));`);
  site.git("add", "scripts"); site.git("commit", "-qm", "note importer");
  expectedFiles = [SITE_FIX_LINEAGE_FILE, "data/model-field-note.json"];
  const more = ledger().map(r => r.arm === "B" ? { ...r, shadow_verdict: "pass" } : r);
  const both = await syncFieldNoteSiteImport({ ...input, fixLineage: { ...input.fixLineage, derivation: derived(more) },
    exportCandidate: () => ({ state: "candidate", note: { releaseId: "note-today", asOf: at } as ModelFieldNoteBody }) }, deps);
  assert.equal(both.state, "staged", JSON.stringify(both));
  assert.equal(opened, 2);
  const noConsent = await syncFieldNoteSiteImport({ ...input, fixLineage: { ...input.fixLineage, receipts: [] } }, deps);
  assert.equal(noConsent.state, "withheld");
  assert.equal(opened, 2);
});

test("W1-T19659 criterion 1: the Fixes file holds the keys, arm names and reasons that the site reads, and no others", () => {
  const lines = ledger().map(r => r.arm === "D" ? { ...r, skipped_reason: "codex:capacity-unread", shadow_verdict: null } : r);
  const { input } = derived(lines);
  assert.deepEqual(Object.keys(input).sort(), ["asOf", "pairs", "rows", "skipped"]);
  for (const row of input.rows) {
    assert.deepEqual(Object.keys(row).sort(), ["arm", "cases", "fixerModel", "medianMinutes", "medianUsd", "passes"]);
  }
  for (const pair of input.pairs) {
    assert.deepEqual(Object.keys(pair).sort(), ["armA", "armB", "bothFail", "bothPass", "mcnemarP", "onlyA", "onlyB"]);
  }
  assert.deepEqual(input.rows.map(r => r.arm), ["fresh", "fresh-notes", "fork"]);
  assert.deepEqual(input.skipped, [{ arm: "other-lab", reason: "codex-capacity-unread", count: 12 }]);
});

test("W1-T19659 criterion 2: with skipped arms but no graded row the Fixes file is withheld", () => {
  const lines = ledger().map(r => r.arm === undefined ? r : { ...r, skipped_reason: "fix-attempt", shadow_verdict: null });
  assert.deepEqual(deriveFixLineageInput(lines), { state: "withheld", reason: "no-row-reaches-the-case-minimum" });
});

/** Every case again under a second fixer model of the first arm, for the first `cases` cases only. */
function withThinModel(cases: number): Row[] {
  return [...ledger(), ...ledger().filter(r => Number(String(r.case_key).split("-").at(-1)) < cases)
    .map(r => ({ ...r, case_key: `${r.case_key}-more`, ...(r.arm === "A" ? { fixer_model: "thin-fixer" } : {}) }))];
}

test("W1-T20329 criterion 1: a comparison counts only cases of rows that the file shows", () => {
  const { input } = derived(withThinModel(4));
  const total = (armA: string, armB: string) => {
    const p = input.pairs.find(pair => pair.armA === armA && pair.armB === armB)!;
    return p.bothPass + p.bothFail + p.onlyA + p.onlyB;
  };
  assert.deepEqual(input.rows.map(r => [r.arm, r.cases]), [["fresh", 12], ["fresh-notes", 16], ["fork", 16], ["other-lab", 16]]);
  assert.equal(total("fresh", "fresh-notes"), 12, "the four cases of the withheld row are not in the comparison");
  assert.equal(total("fresh-notes", "fork"), 16);
  assert.ok(!JSON.stringify(input).includes("thin-fixer"));
  assert.equal(revealsWithheldCases(input), false);
  const row = (arm: string, passes: number) => ({ arm, cases: 12, passes });
  const pair = { armA: "fresh", armB: "fork", bothPass: 8, bothFail: 4, onlyA: 0, onlyB: 0 };
  assert.equal(revealsWithheldCases({ rows: [row("fresh", 8), row("fork", 8)], pairs: [pair] }), false);
  for (const more of [{ bothPass: 9 }, { bothFail: 5 }, { onlyA: 1 }, { onlyB: 1 }]) {
    assert.equal(revealsWithheldCases({ rows: [row("fresh", 8), row("fork", 8)], pairs: [{ ...pair, ...more }] }), true, JSON.stringify(more));
  }
});

test("W1-T20329 criterion 2: the skip counts are shown only when no case is withheld", () => {
  const skipping = (lines: Row[]) => lines.map(r => r.arm === "D" ? { ...r, skipped_reason: "case-setup", shadow_verdict: null } : r);
  assert.deepEqual(derived(skipping(ledger())).input.skipped, [{ arm: "other-lab", reason: "case-setup", count: 12 }]);
  assert.deepEqual(derived(skipping(withThinModel(4))).input.skipped, [], "beside a thin row");
  const unjudged = skipping(ledger()).map(r => r.arm === "C" && r.case_key === "private-case-0" ? { ...r, shadow_verdict: "unavailable" } : r);
  assert.deepEqual(derived(unjudged).input.skipped, [], "beside a case without a verdict");
});

test("W1-T20329 criterion 3: the Fixes file alone or with other approved figures goes to the branch that the fleet merges", () => {
  assert.equal(siteImportBranchFor([SITE_FIX_LINEAGE_FILE]), SITE_CONSENTED_DATA_BRANCH);
  assert.equal(siteImportBranchFor([SITE_FIX_LINEAGE_FILE, "data/model-trials.json"]), SITE_CONSENTED_DATA_BRANCH);
  assert.notEqual(siteImportBranchFor([SITE_FIX_LINEAGE_FILE, "data/a-new-kind.json"]), SITE_CONSENTED_DATA_BRANCH);
});
