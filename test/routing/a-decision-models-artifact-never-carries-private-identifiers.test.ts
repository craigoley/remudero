import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { DECISION_MODELS_MIN_SETTLED, deriveDecisionModelsInput } from "#src/lib/field-trials-decision-models.js";
import { SITE_DECISION_MODELS_FILE, SITE_DECISION_MODELS_SCRIPT, syncFieldNoteSiteImport } from "#src/lib/field-trials-site-import.js";
import type { ReviewTriageScoreGroup } from "#src/lib/review-triage.js";
import { gitRepo } from "#test/helpers/git-repo.js";

test("W1-T16034 criterion 1: a staged decision-models artifact contains no private identifier from its input records", async (t) => {
  const privateIdentifiers = {
    task_id: "W1-T987654",
    repo: "fixture-org/private-routing-fixture",
    review_record_path: "reviews/private-fixture/record-731.md",
  };
  const score = {
    ...privateIdentifiers,
    candidate: "fixture-triage-model",
    question: "docs_only",
    right: DECISION_MODELS_MIN_SETTLED,
    wrong: 2,
    abstained: 0,
    rejected: 0,
    unreadable: 0,
    brier: 0.12,
    logLoss: null,
  } satisfies ReviewTriageScoreGroup & typeof privateIdentifiers;
  const ts = "2026-12-02T12:00:00.000Z";
  const derivation = deriveDecisionModelsInput({
    asOf: ts,
    cells: [],
    triage: [score],
    triageRequests: [{ modelId: score.candidate, settledUsd: 0.01, ts }],
  });
  assert.equal(derivation.state, "derived");

  const site = gitRepo({ scope: t, seedCommit: false, kind: "w1-t16034-site" });
  mkdirSync(join(site.dir, "data"));
  mkdirSync(join(site.dir, "scripts"));
  writeFileSync(join(site.dir, "data/model-field-note-history.json"), '{"releases":[]}');
  // Preserve every scored field from core so the fixture cannot mask a leak by filtering rows.
  writeFileSync(join(site.dir, SITE_DECISION_MODELS_SCRIPT), `
    import { readFileSync, writeFileSync } from "node:fs";
    const [inputPath, consentAt, out] = process.argv.slice(2);
    const input = JSON.parse(readFileSync(inputPath, "utf8"));
    writeFileSync(out, JSON.stringify({ schema: "decision-models-v1", ...input, consent: { at: consentAt } }));
  `);
  site.git("add", "-A");
  site.git("commit", "-qm", "seed site fixture");

  let artifact: string | undefined;
  const outcome = await syncFieldNoteSiteImport({
    workRoot: join(site.dir, "scratch"),
    nowIso: ts,
    exportCandidate: () => ({ state: "withheld", reason: "aggregate-only pass" }),
    decisionModels: { derivation, receipts: ["owner-2026-10-27-fixture"] },
  }, {
    siteUrl: pathToFileURL(site.dir).href,
    writeProof: async () => ({ ok: true }),
    fetch: (args) => {
      const path = args[3];
      if (path?.endsWith("/git/trees")) {
        const request = JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")) as {
          tree: { path: string; content: string }[];
        };
        artifact = request.tree.find((entry) => entry.path === SITE_DECISION_MODELS_FILE)?.content;
        return { sha: "fixture-tree" };
      }
      if (path?.endsWith("/git/commits")) return { sha: "fixture-commit" };
      if (path?.includes("/git/refs/heads/")) return {};
      if (args[1]?.includes("/pulls?head=")) return [];
      if (path?.endsWith("/pulls")) return { number: 1, html_url: "https://example.test/pull/1" };
      throw new Error(`Unexpected site request: ${args.join(" ")}`);
    },
  });

  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  assert.ok(artifact, "the staged tree contains data/decision-models.json");
  const { triage } = JSON.parse(artifact);
  assert.equal(triage.length, 1);
  assert.equal(triage[0].modelId, score.candidate);
  assert.equal(triage[0].right, score.right);
  for (const [field, value] of Object.entries(privateIdentifiers)) {
    assert.ok(!artifact.includes(value), `the staged artifact leaked ${field}`);
  }
});
