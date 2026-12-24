/**
 * W1-T17712 — the daily field-trials pass sends every registered model trial to the site's Trials page.
 *
 * The trial's own daily result rows (lib/model-trial.ts) become the input of the site's derivation (remudero-site
 * scripts/derive-model-trials.mjs, PORTAL-T98). The site here is a real local git repository with a stub that keeps that
 * script's contract: argv `<input> <consent-at> <out>`, schema model-trials-v1. GitHub is an in-memory REST fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { deriveModelTrialsInput, readModelTrialRows, type ModelTrialsDerivation } from "#src/lib/field-trials-model-trials.js";
import { modelTrialsSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";
import { SITE_CONSENTED_DATA_BRANCH, SITE_MODEL_TRIALS_FILE, SITE_MODEL_TRIALS_SCRIPT, syncFieldNoteSiteImport } from "#src/lib/field-trials-site-import.js";
import { evaluateModelTrial, MODEL_TRIAL_RESULT_STEP, type ModelTrial } from "#src/lib/model-trial.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = "2026-03-09T12:00:00.000Z";
const RECEIPT = "owner-2026-02-27-craig-oley";
const trial = (id: string, candidate = "claude-new-2"): ModelTrial => ({
  id, capability: "frontier", startedOn: "2026-03-01", arms: { baseline: { modelId: "claude-old-1" }, candidate: { modelId: candidate } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 40, horizonHours: 48, stopOn: "2026-03-28" },
});
/** The row recordModelTrialResults appends for `day`, with `settled` tasks in each arm. */
function resultRow(of: ModelTrial, day: string, settled: number): Record<string, unknown> {
  const result = evaluateModelTrial([], of, Date.parse(`${day}T06:00:00.000Z`));
  for (const arm of ["baseline", "candidate"] as const) Object.assign(result.arms[arm], { assigned: settled + 12, settled, successes: settled - 5, pending: 12 });
  return { ts: `${day}T06:00:00.000Z`, step: MODEL_TRIAL_RESULT_STEP, run_id: `MODEL-TRIAL-${of.id}-${day}`, task_id: of.id, ...result };
}

const SITE_SCRIPT = `import { readFileSync, writeFileSync } from "node:fs";
const [input, at, out] = process.argv.slice(2);
if (!input || !at || !out) throw new Error("usage");
const { asOf, trials } = JSON.parse(readFileSync(input, "utf8"));
writeFileSync(out, JSON.stringify({ schema: "model-trials-v1", asOf, consent: { by: "owner", at }, trials }, null, 2) + "\\n");
`;

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17712-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function importPass(t: TestContext, derivation: ModelTrialsDerivation) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "w1-t17712-site" });
  mkdirSync(join(repo.dir, "data"));
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, "data", "model-field-note-history.json"), JSON.stringify({ releases: [] }));
  writeFileSync(join(repo.dir, SITE_MODEL_TRIALS_FILE), `${JSON.stringify({ schema: "model-trials-v1", unpublished: true }, null, 2)}\n`);
  writeFileSync(join(repo.dir, SITE_MODEL_TRIALS_SCRIPT), SITE_SCRIPT);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  const files = new Map<string, string>();
  const bodies: string[] = [];
  const refs: string[] = [];
  const fetch: GhApiFetcher = (args) => {
    const path = args[1] === "--method" ? args[3]! : args[1]!;
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    if (path.endsWith("/git/trees")) {
      const { tree } = JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")) as { tree: { path: string; content: string }[] };
      for (const file of tree) files.set(file.path, file.content);
      return { sha: "tree-1" };
    }
    if (path.endsWith("/git/commits")) return { sha: "commit-1" };
    if (path.includes("/git/refs/heads/")) { refs.push(path); return {}; }
    if (path.includes("/pulls?head=")) return [];
    if (path.endsWith("/pulls")) { bodies.push(field("body")!); return { number: 600, html_url: "https://github.com/craigoley/remudero-site/pull/600", body: field("body") }; }
    throw new Error(`unexpected GitHub call: ${args.join(" ")}`);
  };
  const outcome = await syncFieldNoteSiteImport({ workRoot: join(scratch(t), "work"), nowIso: NOW,
    exportCandidate: () => ({ state: "withheld", reason: "no-new-window" }), modelTrials: { derivation, receipts: [RECEIPT] } },
  { siteUrl: pathToFileURL(repo.dir).href, fetch, writeProof: async () => ({ ok: true }) });
  return { outcome, files, bodies, refs };
}

test("W1-T17712 criterion 1: a registered trial's newest result reaches the site's file through the site's own script", async (t) => {
  const of = trial("new-vs-old");
  const rows = [resultRow(of, "2026-03-08", 30), resultRow(of, "2026-03-09", 44)];
  const derivation = deriveModelTrialsInput(rows, [of]);
  const { outcome, files, bodies, refs } = await importPass(t, derivation);
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  assert.deepEqual("modelTrials" in outcome && outcome.modelTrials, { state: "written", consentAt: "2026-02-27T23:59:59.999Z", withheldRows: 0 });
  assert.deepEqual([...files.keys()], [SITE_MODEL_TRIALS_FILE]);
  const published = JSON.parse(files.get(SITE_MODEL_TRIALS_FILE)!);
  assert.equal(published.asOf, "2026-03-09T06:00:00.000Z", "as of the newest result, never the clock");
  assert.deepEqual([published.trials[0].trialId, published.trials[0].status, published.trials[0].comparisons[0].arms.candidate.settled], ["new-vs-old", "collecting", 44]);
  assert.match(bodies[0]!, /^- Model trials: data\/model-trials\.json derived by scripts\/derive-model-trials\.mjs/m);
  assert.ok(refs.length > 0 && refs.every((ref) => ref.endsWith(SITE_CONSENTED_DATA_BRANCH)), "the owner approved trial results, so this update merges after review");
  // The same evidence derives the same bytes, so a pass with nothing new changes nothing.
  assert.equal(JSON.stringify(deriveModelTrialsInput(rows, [of])), JSON.stringify(derivation));
});

test("W1-T17712 criterion 2: a trial with a withheld model or no result is left out, and with none left nothing is written", async (t) => {
  const open = trial("open"), secret = trial("secret", "vendor/hush-1"), fresh = trial("fresh");
  const rows = [resultRow(open, "2026-03-09", 44), resultRow(secret, "2026-03-09", 44)];
  const hush = (text: string) => text.includes("hush");
  const derived = deriveModelTrialsInput(rows, [open, secret, fresh], hush);
  assert.ok(derived.state === "derived");
  assert.deepEqual([derived.input.trials.map((item) => item.trialId), derived.withheldRows], [["open"], 2]);
  for (const own of ["run_id", "MODEL-TRIAL", "task_id", "hush"]) assert.ok(!JSON.stringify(derived.input).includes(own), own);

  assert.deepEqual(deriveModelTrialsInput(rows, []), { state: "withheld", reason: "no-registered-trial" });
  const none = deriveModelTrialsInput(rows, [secret, fresh], hush);
  const { outcome, files } = await importPass(t, none);
  assert.deepEqual(outcome, { state: "withheld", reason: "no-new-window", modelTrials: { state: "not-written", reason: "no-publishable-trial-has-a-result" } });
  assert.equal(files.size, 0);
});

test("W1-T17712 criterion 3: only core's own ledger is read, under core's own grant, and an unreadable trial holds back no other file", async (t) => {
  const dir = scratch(t);
  const of = trial("new-vs-old");
  writeFileSync(join(dir, "ledger.ndjson"), [{ ts: "2026-03-09T05:00:00.000Z", step: "worker.attempt", task_id: "W1-T1" }, resultRow(of, "2026-03-09", 44)]
    .map((row) => `${JSON.stringify(row)}\n`).join(""));
  assert.deepEqual((await readModelTrialRows(dir)).map((row) => row.trial_id), ["new-vs-old"]);
  const core = { repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: RECEIPT };
  const consent = (repos: object[]) => ({ version: "field-trials-consent-v1", repos }) as FieldTrialsConsent;
  const sources = [{ label: "console", repo: "craigoley/remudero-console", dir: "/never-read" }, { label: "core", repo: "craigoley/remudero", dir }];

  const granted = await modelTrialsSource({ sources, consent: consent([core]), trials: () => [of] });
  assert.deepEqual([granted.receipts, granted.derivation.state], [[RECEIPT], "derived"]);
  const satellite = await modelTrialsSource({ sources, consent: consent([{ ...core, revoked: true }, { ...core, repo: "craigoley/remudero-console" }]), trials: () => [of] });
  assert.deepEqual(satellite, { receipts: [], derivation: { state: "withheld", reason: "no-consented-core-ledger" } });
  const broken = await modelTrialsSource({ sources, consent: consent([core]), trials: () => { throw new Error("model trial new-vs-old: no decision"); } });
  assert.deepEqual(broken.derivation, { state: "withheld", reason: "trial-unreadable: model trial new-vs-old: no decision" });
});
