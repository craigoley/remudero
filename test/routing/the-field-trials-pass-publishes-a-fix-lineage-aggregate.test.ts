import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deriveFixLineageInput, SITE_FIX_LINEAGE_FILE } from "#src/lib/field-trials-fix-lineage.js";
import { fixLineageSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { syncFieldNoteSiteImport, SITE_IMPORT_BRANCH } from "#src/lib/field-trials-site-import.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Row = Record<string, unknown>;
const at = "2026-12-20T12:00:00.000Z";
function ledger(): Row[] {
  return Array.from({ length: 12 }, (_, i) => [
    ...["A", "B", "C", "D"].map(arm => ({ step: "fix.lineage_replay", ts: at, arm, case_key: `private-case-${i}`, run_id: "private-run",
      fixer_model: arm === "D" ? "gpt-5" : "claude-sonnet-4", fixer_provider: arm === "D" ? "codex" : "claude",
      shadow_verdict: arm === "A" || i < 6 ? "pass" : "fail", skipped_reason: null,
      regressed_criteria: i === 0 ? [1] : [], tokens: { input: 100 + i, output: 999 }, wall_ms: 60_000 * (i + 1),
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
  assert.deepEqual([input.asOf, input.windowStart], [at, at]);
  assert.deepEqual(input.rows[0], { arm: "A", fixerModel: "claude-sonnet-4", cases: 12, nextReviewPasses: 12,
    regressedCriteriaCases: 1, medianInputTokens: 105.5, medianWallMinutes: 6.5 });
  assert.equal(input.rows.length, 4);
  const secondModel = ledger().map(r => ({ ...r, case_key: `${r.case_key}-second-model`, fixer_model: "another-fixer" }));
  const models = derived([...ledger(), ...secondModel]).input.rows.filter(r => r.arm === "A");
  assert.deepEqual(models.map(r => [r.fixerModel, r.cases]), [["another-fixer", 12], ["claude-sonnet-4", 12]]);
  assert.equal(input.pairs.length, 6);
  assert.ok(Math.abs(input.pairs[0]!.pValue - 0.03125) < 1e-12);
  assert.deepEqual({ ...input.pairs[0], pValue: 0.03125 }, { left: "A", right: "B", pairs: 12, bothPass: 6, bothFail: 0,
    paidOnly: 6, controlOnly: 0, discordant: 6, pValue: 0.03125 });
  const swapped = ledger().map(r => r.arm === "A" ? { ...r, shadow_verdict: "fail" } : r);
  assert.equal(derived(swapped).input.pairs[0]!.controlOnly, 6);
  assert.equal(derived([...ledger(), ...ledger()]).input.rows[0]!.cases, 12);
  assert.equal(deriveFixLineageInput(ledger().filter(r => r.step !== "fix.lineage_replay.case")).state, "withheld");
});

test("field-trials fix-lineage: skipped arms are counted per reason and never folded into another arm", () => {
  const lines = ledger().map(r => r.arm === "C" ? { ...r, skipped_reason: "builder-transcript-absent", shadow_verdict: null }
    : r.arm === "D" ? { ...r, skipped_reason: "fix-attempt: private-error-details", shadow_verdict: null } : r);
  const { input } = derived(lines);
  assert.deepEqual(input.rows.map(r => r.arm), ["A", "B"]);
  assert.deepEqual(input.skipped, [{ arm: "C", reason: "builder-transcript-absent", cases: 12 },
    { arm: "D", reason: "fix-attempt", cases: 12 }]);
  assert.equal(input.pairs.length, 1);
  const thin = lines.filter(r => r.arm !== "C" || !String(r.case_key).endsWith("-0") && !String(r.case_key).endsWith("-1") && !String(r.case_key).endsWith("-2"));
  assert.deepEqual(derived(thin).input.skipped.map(r => r.arm), ["D"]);
  const missing = ledger().map(r => ({ ...r, tokens: null, wall_ms: null }));
  assert.equal(derived(missing).input.rows[0]!.medianInputTokens, null);
  assert.equal(derived(missing).input.rows[0]!.medianWallMinutes, null);
});

test("field-trials fix-lineage: no identifier or text enters the file and a row under 10 cases is withheld", async t => {
  const lines = ledger().filter(r => !(r.arm === "D" && Number(String(r.case_key).split("-").at(-1)) >= 9));
  const result = derived(lines);
  assert.deepEqual(result.input.rows.map(r => r.arm), ["A", "B", "C"]);
  assert.ok(result.input.pairs.every(p => p.left !== "D" && p.right !== "D"));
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
    if (path.includes("/git/refs")) { assert.ok(path.includes(SITE_IMPORT_BRANCH)); return {}; }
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
  assert.deepEqual(JSON.parse(content), derived().input);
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
