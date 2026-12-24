import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runGardenAsync, type GardenerDeps, type GardenLandOpts } from "#src/lib/gardener.js";
import { OPERATOR_RELEASES_FILE, recordOperatorRelease } from "#src/lib/machine-filing-judge.js";
import { releasePinMatches } from "#src/lib/operator-release.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildRedesignSources, redesignCandidates, redesignGardenSpec, type RedesignSources } from "#src/lib/redesign-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// W1-T18767: W1-T10667 was refused, settled by hand and released by the operator. The Architect then added a paragraph to its
// amendment, so the release no longer matched the record and the task waited for the operator a second time.

const ID = "W1-T100";
const SHARD = "plan/tasks.d/settled.yaml";
const REFUSED = "2026-12-23T01:18:00.000Z";
const RELEASED = "2026-12-23T18:16:44.000Z";
const HOLD = "  #   this task is held from dispatch until its record changes; an Architect must make the change above";
const clock = fixedClock(Date.parse("2026-12-23T18:56:00Z"));

const record = (opts: { hold?: boolean; title?: string } = {}) => [
  `- id: ${ID}`, `  title: ${opts.title ?? "cover the entry point"}`, "  repo: remudero", "  type: implement",
  "  verify: auto", "  risk: low", "  depends_on: []",
  `  # refusal-amendment (${ID}, run run-example, ${REFUSED}): the worker refused criterion 1 [outside-declared-files]`,
  "  #   worker evidence: the entry point needs a runtime test.",
  ...(opts.hold ? [HOLD] : []),
  "  status: queued", "  files:", "    - src/example.ts", "  acceptance:", "    - claim: the entry point works",
  '      proof: "grep: entry in src/example.ts"', "",
].join("\n");

function fixture(t: TestContext, text = record()) {
  const { dir: root } = gitRepo({ scope: t, kind: "redesign-release" });
  const stateDir = join(root, "state");
  for (const dir of ["plan/tasks.d", "src", "state"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(root, SHARD), text);
  writeFileSync(join(root, "src/example.ts"), "export {};\n");
  const rows: Array<Record<string, unknown>> = [];
  const landed: GardenLandOpts[] = [];
  const prompts: string[] = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir, clock, seed: 1,
    log: (step, data) => { rows.push({ ...data, step, ts: clock.iso() }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: (opts) => { landed.push(opts); return "https://example.test/pull/100"; }, dispose: () => {} }),
  };
  const overrides: Partial<RedesignSources> = {
    judgeText: async (prompt) => {
      prompts.push(prompt);
      return `REDESIGN: ${JSON.stringify({ verdict: "amend", amendment: "Exercise the runtime entry point.", reason: "A clearer test boundary." })}`;
    },
    ledger: (steps, since) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
  };
  const release = (at = RELEASED, of = text) => recordOperatorRelease(stateDir, parseTasksFromYaml(of, SHARD)[0]!, at);
  const asked = (over: Partial<RedesignSources> = {}) => redesignCandidates(buildRedesignSources(deps, { ...overrides, ...over })).map((c) => c.id);
  return { root, stateDir, rows, landed, prompts, release, asked, run: () => runGardenAsync(redesignGardenSpec(deps, overrides), deps),
    shard: () => readFileSync(join(root, SHARD), "utf8") };
}

test("a refusal settled before the operator's release never reaches the Architect", async (t) => {
  const w = fixture(t);
  assert.deepEqual(w.asked(), [ID], "without a release the old refusal is the Architect's");
  w.release();
  assert.deepEqual(w.asked(), []);
  await w.run();
  assert.deepEqual(w.prompts, []);
  assert.deepEqual(w.landed, []);
  assert.equal(w.shard(), record(), "the record keeps every byte");
  const recorded = JSON.parse(readFileSync(join(w.stateDir, OPERATOR_RELEASES_FILE), "utf8")).releases[ID].pin;
  assert.ok(releasePinMatches(parseTasksFromYaml(w.shard(), SHARD)[0]!, recorded), "the operator's release still covers the record");
});

test("the release is read from the operator release file, and an unreadable file fails the pass", async (t) => {
  const w = fixture(t);
  w.release();
  assert.deepEqual(w.asked(), []);
  writeFileSync(join(w.stateDir, OPERATOR_RELEASES_FILE), "{ torn");
  assert.throws(() => w.asked(), SyntaxError);
  await w.run().catch(() => undefined);
  assert.deepEqual(w.prompts, [], "a file that cannot be read is not read as no release");
  assert.deepEqual(w.landed, []);
});

test("a task with a live or newer refusal still reaches the Architect", (t) => {
  const live = fixture(t, record({ hold: true }));
  live.release();
  assert.deepEqual(live.asked(), [ID], "a hold line that still stands ends only when the record changes");

  const newer = fixture(t);
  newer.release("2026-12-23T01:00:00.000Z");
  assert.deepEqual(newer.asked(), [ID], "a refusal after the release is not answered by it");

  const changed = fixture(t, record({ title: "cover the other entry point" }));
  changed.release(RELEASED, record());
  assert.deepEqual(changed.asked(), [ID], "a release of an earlier contract covers nothing");

  const legacy = fixture(t);
  for (const entry of [RELEASED, { legacy: RELEASED }, { requires_reapproval: true }, { at: RELEASED }]) {
    writeFileSync(join(legacy.stateDir, OPERATOR_RELEASES_FILE), JSON.stringify({ releases: { [ID]: entry } }));
    assert.deepEqual(legacy.asked(), [ID], `an entry without a pin and a time covers nothing: ${JSON.stringify(entry)}`);
  }

  const held = fixture(t);
  held.release();
  for (const ts of ["2026-12-23T17:00:00Z", "2026-12-23T18:50:00Z"]) {
    held.rows.push({ step: "sweep.disposed", ts, pr_number: 7, task_id: ID, head_sha: "a".repeat(40),
      disposition: "refused-escalate", reason: "fix needs design at this exact head" });
  }
  assert.deepEqual(held.asked(), [ID], "a pull request the sweep holds is evidence of its own");
});
