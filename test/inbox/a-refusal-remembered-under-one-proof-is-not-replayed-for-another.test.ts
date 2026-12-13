import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { landTaskFilesAsync, rememberedRecordRefusal, type LandTaskFilesOpts, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

type Row = { step: string } & Record<string, unknown>;
type Failure = PlanPrPreflightResult["failures"][number];
type Entry = { path: string; blob: string; rules: string[]; failures: Failure[]; reason?: string; proof?: string; first_refused_at: string };

const TARGET = { owner: "acme", repo: "remudero-ops" };
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const MEMORY = "state/task-files-landing-refused-blobs.json";
// The shape of a held-rebuild record the plan gardener withdraws in the ops catalog (W1-T14456 on 2026-12-13).
const ID = "W1-T14456";
const PATH = `plan/tasks.d/${ID}-a-held-rebuild-of-a-merged-task.yaml`;
const QUEUED = [
  `- id: ${ID}`,
  `  title: "A held rebuild of a merged task"`,
  "  repo: remudero",
  "  priority: 1",
  "  type: implement",
  "  status: queued",
  "  origin: \"held-rebuild:W1-T14455\"",
  "",
].join("\n");
const WITHDRAWN = QUEUED.replace("  status: queued\n", [
  "  status: queued",
  "  retirement: withdrawn",
  "  # plan gardener: retire W1-T14456 — It is a held rebuild of W1-T14455, which is merged.",
  "",
].join("\n"));
// The gardener's proof before W1-T16758 grepped its comment marker; since then it greps the line its edit writes.
const OLD_PROOF = `grep: plan gardener: retire ${ID} in ${PATH}`;
const NEW_PROOF = `grep: ^  retirement: withdrawn$ in ${PATH}`;
const commentOnly = (proof: string): Failure => ({ check: "proof-discrimination", firstLine: `PR-body proof ${JSON.stringify(proof)} matches only comment lines` });
const input = (proof: string, content = WITHDRAWN): TaskFileInput => ({ relPath: PATH, content, claim: `the plan gardener retires ${ID}`, proof });
const red = (...failures: Failure[]): PlanPrPreflightResult => ({ ok: false, failures, unreadable: [] });
const blobOf = (content: string): string => execFileSync("git", ["hash-object", "--stdin"], { input: content, encoding: "utf8" }).trim();

/** An ops origin whose main holds the queued record, a clone the landing runs in, and a preflight that counts its runs. */
function world(t: TestContext) {
  const stateRoot = mkdtempSync(join(tmpdir(), "rmd-w1-t16849-"));
  t.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const origin = gitRepo({ scope: t, bare: true, kind: "w1-t16849-origin" });
  const author = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "w1-t16849-author" });
  // world.txt makes each world's tree its own, so the landing's in-process verdict memory never carries between tests.
  for (const [path, content] of Object.entries({ "plan/tasks.yaml": "[]\n", [PATH]: QUEUED, "world.txt": stateRoot })) {
    mkdirSync(join(author.dir, path, ".."), { recursive: true });
    writeFileSync(join(author.dir, path), content);
  }
  author.git("add", "-A");
  author.git("commit", "--quiet", "-m", "chore: seed main");
  author.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  const repo = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "w1-t16849-repo" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const rows: Row[] = [];
  const runs: string[] = [];
  const verdicts = new Map<string, PlanPrPreflightResult>();
  const options: LandTaskFilesOpts = {
    stateRoot, targetRepository: TARGET, stageOnly: true, clock: fixedClock(Date.parse("2026-12-13T16:00:00.000Z")),
    log: (step, fields = {}) => void rows.push({ step, ...fields }),
    gh: () => "[]",
    planPrPreflight: async (_sha, pr) => {
      const proof = [OLD_PROOF, NEW_PROOF].find((p) => pr.body.includes(p));
      if (proof === undefined) return GREEN; // main's own probe
      runs.push(proof);
      return verdicts.get(proof) ?? GREEN;
    },
  };
  const seed = (entry: Entry): void => {
    mkdirSync(join(stateRoot, "state"), { recursive: true });
    writeFileSync(join(stateRoot, MEMORY), `${JSON.stringify({ [entry.blob]: entry }, null, 2)}\n`);
  };
  return {
    stateRoot, rows, runs, verdicts, seed,
    land: (inputs: TaskFileInput[]) => withLiveWritesAllowed(() => landTaskFilesAsync(repo.dir, inputs, options)),
    memory: () => JSON.parse(readFileSync(join(stateRoot, MEMORY), "utf8")) as Record<string, Entry>,
  };
}

// The entry as the host's memory file held it on 2026-12-13: written before proofs were kept, so it names none.
const legacyEntry = (): Entry => ({
  path: PATH, blob: blobOf(WITHDRAWN), rules: ["proof-discrimination"], failures: [commentOnly(OLD_PROOF)],
  first_refused_at: "2026-12-12T11:21:57.000Z",
});

test("W1-T16849 criterion 1: a legacy comment-marker refusal is not replayed for the gardener's new proof; the preflight runs once and the record is not refused", async (t) => {
  const w = world(t);
  const legacy = legacyEntry();
  w.seed(legacy);
  assert.equal(rememberedRecordRefusal(w.stateRoot, PATH, legacy.blob)?.rules[0], "proof-discrimination", "control: the seeded entry is a readable memory");

  const landed = await w.land([input(NEW_PROOF)]);
  assert.deepEqual(w.runs, [NEW_PROOF], "the preflight runs for the new proof instead of replaying the old verdict");
  assert.deepEqual(landed.refused, [], "the edit is not refused");
  assert.equal(rememberedRecordRefusal(w.stateRoot, PATH, legacy.blob, NEW_PROOF), undefined, "a proof-less entry never answers for a stated proof");
});

test("W1-T16849 criterion 2: a proof-discrimination refusal stored now keeps its proof and answers only for that proof", async (t) => {
  const w = world(t);
  w.verdicts.set(OLD_PROOF, red(commentOnly(OLD_PROOF)));

  const first = await w.land([input(OLD_PROOF)]);
  assert.deepEqual(w.runs, [OLD_PROOF]);
  assert.deepEqual(first.refused.map((r) => [r.path, r.rules]), [[PATH, ["proof-discrimination"]]]);
  const stored = w.memory()[blobOf(WITHDRAWN)];
  assert.equal(stored?.proof, OLD_PROOF, "the stored refusal names the proof it was judged under");

  const again = await w.land([input(OLD_PROOF)]);
  assert.deepEqual(w.runs, [OLD_PROOF], "the same bytes under the same proof are refused from memory");
  assert.deepEqual(again.refused.map((r) => [r.rules, r.remembered_at]), [[["proof-discrimination"], "2026-12-13T16:00:00.000Z"]]);

  const other = await w.land([input(NEW_PROOF)]);
  assert.deepEqual(w.runs, [OLD_PROOF, NEW_PROOF], "the same bytes under another proof run the preflight");
  assert.deepEqual(other.refused, []);
});

test("W1-T16849 criterion 3: a remembered lint-plan or destination-gate refusal answers for any proof, as before", async (t) => {
  for (const entry of [
    { ...legacyEntry(), rules: ["lint-plan"], failures: [{ check: "lint-plan", firstLine: `${PATH}: ${ID}: design-invariant-proof: the invariant names no proof` }] },
    { ...legacyEntry(), rules: ["destination-gate"], failures: [], reason: "the plan destination gate refused it: leak (run 1)" },
    { ...legacyEntry(), rules: ["lint-plan"], failures: [{ check: "lint-plan", firstLine: `${PATH}: ${ID}: sizing` }], proof: OLD_PROOF },
  ] satisfies Entry[]) {
    const w = world(t);
    w.seed(entry);
    const landed = await w.land([input(NEW_PROOF)]);
    assert.deepEqual(w.runs, [], `${entry.rules[0]} is answered from memory without a preflight run`);
    assert.deepEqual(landed.refused.map((r) => [r.path, r.rules, r.remembered_at]), [[PATH, entry.rules, entry.first_refused_at]]);
    assert.equal(rememberedRecordRefusal(w.stateRoot, PATH, entry.blob, NEW_PROOF)?.rules[0], entry.rules[0]);
  }
});
