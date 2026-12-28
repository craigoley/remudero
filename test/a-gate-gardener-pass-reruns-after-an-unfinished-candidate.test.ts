import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock, systemClock } from "#src/lib/clock.js";
import { gateGardenSpec, loadGateProbes, type GateGardenClass } from "#src/lib/gate-gardener.js";
import { gardenStatePath, runGardenAsync } from "#src/lib/gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const probes = await loadGateProbes(REPO_ROOT);
const DAY_MS = 86_400_000;

/** A pass whose draw loses must leave the candidate for the next one, although nothing in the inventory changed. */
async function laterPassActs(t: TestContext, actionClass: GateGardenClass, files: Record<string, string>): Promise<void> {
  const repo = gitRepo({ scope: t });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put("plan/tasks.yaml", "[]\n");
  put(".github/workflows/ci-gate.yml", "jobs:\n  ci-gate:\n    env:\n      REQUIRED: '[]'\n      ADVISORY: '[]'\n");
  put("scripts/source-size-baseline.json", "{}\n");
  put("scripts/learnings-budget-baseline.json", '{"measuredChars":0,"measuredActiveEntries":0,"capChars":42000}\n');
  put("learnings/platform.yaml", "- id: alpha\n  fact: A short fact.\n  lifecycle: active\n");
  for (const [path, text] of Object.entries(files)) put(path, text);
  repo.git("add", ".");
  repo.git("commit", "-qm", "gate inputs");
  repo.addRemote("origin", "https://github.com/fixture/gates.git");
  const stateDir = join(repo.dir, ".state");
  mkdirSync(stateDir);
  for (const off of ["tighten", "refresh", "demote", "defuse", "false-positive", "compress", "headroom"]) {
    if (off !== actionClass) writeFileSync(join(stateDir, `GATE_OFF-${off}`), "");
  }
  const landed: string[] = [];
  const now = systemClock.now();
  const pass = (days: number) => {
    const deps = { repoRoot: repo.dir, stateDir, clock: fixedClock(now + days * DAY_MS), seed: 1, log: () => {},
      openWorkspace: () => ({ root: repo.dir, branch: "run-unfiled-1795484000851", dispose: () => {},
        land: (opts: { title: string }) => { landed.push(opts.title); return "https://github.com/fixture/gates/pull/9"; } }) };
    // No open pull request covers the candidate.
    return withGhShim([{ when: "pulls?state=open", stdout: "[[]]" }],
      () => runGardenAsync(gateGardenSpec(deps, probes, { mintTaskId: () => "W1-T999960" }), deps));
  };
  const statePath = gardenStatePath(stateDir, "gate");
  const arms = (alpha: number, beta: number) => ({ classes: { [actionClass]: { alpha, beta } } });
  // Beta(1, 10^6) never reaches even odds, so the first pass sees the candidate and files nothing.
  writeFileSync(statePath, JSON.stringify(arms(1, 1_000_000)) + "\n");
  const first = await pass(0);
  assert.deepEqual(first.plan?.acting, []);
  assert.equal(landed.length, 0);
  const seen = JSON.parse(readFileSync(statePath, "utf8")) as { lastPass?: { fingerprint: string } };
  assert.ok(seen.lastPass?.fingerprint, "the first pass recorded the candidate it left unfiled");
  // The next day the draw wins over the same inventory.
  writeFileSync(statePath, JSON.stringify({ ...seen, ...arms(1_000_000, 1) }) + "\n");
  const second = await pass(1);
  assert.equal(second.ran, true, "an unchanged fingerprint over an unfiled candidate is not work done");
  assert.deepEqual(second.plan?.acting, [actionClass]);
  assert.equal(landed.length, 1);
}

test("W1-T14589: an unfinished compress candidate runs on the next pass", async (t) => {
  await laterPassActs(t, "compress", { "src/subject.ts": "// operative comment\n".repeat(900) + "export const unchanged = 1;\n" });
});

test("W1-T14589: an unfinished headroom candidate runs on the next pass", async (t) => {
  const copy = Array.from({ length: 40 }, (_, i) => `export function f${i}(a: number, b: number): number { const c = a * ${i} + b; return c - ${i}; }`).join("\n") + "\n";
  await laterPassActs(t, "headroom", { "src/a.ts": copy, "src/b.ts": copy,
    ".jscpd.json": JSON.stringify({ threshold: 40, minTokens: 50, minLines: 5, format: ["typescript"], reporters: ["console"] }) + "\n" });
});
