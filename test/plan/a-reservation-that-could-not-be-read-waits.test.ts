// W1-T18889: "could not look" is not "refused". A reservation the check could not read says nothing about who holds the
// id, so the filing waits and is asked again; it is neither declined nor pushed. The check, git and the remote are real;
// a `git` in front of the real one fails the fetch of one reservation as often as a test asks.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-expect-error -- a plain CI script with no type declarations.
import * as gate from "#scripts/task-id-existence-check.mjs";
import { planPrPreflight, planPrPreflightAsync, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FILER = "run-W1-T18889-filer";

/** A plan repo whose remote holds the reservation W1-T9100 for `holder`, and a filing that adds that id. */
function filing(t: TestContext, holder = FILER) {
  const { dir } = ownedFixtureDir(t, "w1-t18889");
  const { origin, clone } = originWithClone(join(dir, "repo"), { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  const base = clone.git("rev-parse", "HEAD").trim();
  clone.git("commit", "-q", "--allow-empty", "-m", "rmd-id reservation 1@host 2026-12-25T00:00:00.000Z", "-m", `rmd-id holder branch=${holder} source=automatic`);
  clone.git("push", "-q", "origin", "HEAD:refs/rmd-id/W1-T9100");
  clone.git("reset", "-q", "--hard", base);
  writeFileSync(join(clone.dir, "plan", "tasks.yaml"), "- id: W1-T9100\n  title: a filing\n");
  const baseline = join(dir, "baseline.json");
  writeFileSync(baseline, "[]\n");
  const fetches = join(dir, "fetches");
  writeFileSync(fetches, "");

  const gh = ghShim([{ when: "", stdout: "[]" }], { kind: "w1-t18889" });

  /** Runs the real check while the first `failures` fetches of the reservation fail. */
  const check = (failures: number, cited = ""): { status: number; output: string; fetches: number } => {
    writeFileSync(join(clone.dir, "plan", "tasks.yaml"), `- id: W1-T9100\n  title: a filing${cited}\n`);
    writeFileSync(fetches, "");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in *"fetch "*"refs/rmd-id/W1-T9100"*)
  echo x >> "${fetches}"
  if [ "$(wc -l < "${fetches}")" -le ${failures} ]; then echo "fatal: couldn't find remote ref" >&2; exit 128; fi ;;
esac
PATH="$RMD_TEST_REAL_PATH" exec git "$@"
`);
    chmodSync(join(bin, "git"), 0o755);
    const saved = { path: process.env.PATH, exitCode: process.exitCode, error: console.error, log: console.log, warn: console.warn };
    const said: string[] = [];
    const keep = (...words: unknown[]): void => void said.push(words.join(" "));
    process.env.RMD_TEST_REAL_PATH = saved.path;
    process.env.PATH = `${bin}:${gh.dir}:${saved.path}`;
    process.exitCode = undefined;
    Object.assign(console, { error: keep, log: keep, warn: keep });
    try {
      gate.main(["--cwd", clone.dir, "--remote", origin.dir, "--base", base, "--baseline", baseline, "--head-ref", FILER, "--owner", "acme", "--repo", "ops"]);
      return { status: Number(process.exitCode ?? 0), output: said.join("\n"), fetches: readFileSync(fetches, "utf8").split("\n").length - 1 };
    } finally {
      Object.assign(console, { error: saved.error, log: saved.log, warn: saved.warn });
      process.env.PATH = saved.path;
      delete process.env.RMD_TEST_REAL_PATH;
      process.exitCode = saved.exitCode;
    }
  };
  return { check };
}

/** What a filing lane reads when the tree's own check answers `output`: both default forms of the preflight. */
async function lanesRead(t: TestContext, status: number, output: string): Promise<PlanPrPreflightResult[]> {
  const { dir } = ownedFixtureDir(t, "w1-t18889-lane");
  const { clone } = originWithClone(join(dir, "repo"), { scope: t, seed: {
    "scripts/task-id-existence-check.mjs": `console.error(${JSON.stringify(output)});\nprocess.exit(${status});\n`,
  } });
  const ok = () => ({ status: 0, output: "" });
  const input = { cwd: clone.dir, title: "chore(plan): file one task", body: "" };
  return [
    planPrPreflight(input, { lintPlan: ok, checkProof: () => 0, shardCensus: ok }),
    await planPrPreflightAsync(input, { lintPlan: async () => ok(), checkProof: async () => 0, shardCensus: async () => ok() }),
  ];
}

test("W1-T18889 criterion 1: a reservation missing from one fetch is read by the next one", (t) => {
  const read = filing(t).check(1);
  assert.deepEqual([read.status, read.fetches], [0, 2], read.output);
});

test("W1-T18889 criterion 2: a filing whose reservation cannot be read waits and is neither refused nor pushed", async (t) => {
  const read = filing(t).check(99);
  assert.equal(read.fetches, 3, "the check stops asking after three tries");
  assert.equal(read.status, 1, "the check itself still fails, so a pull request does not pass on an unread reservation");
  for (const lane of await lanesRead(t, read.status, read.output)) {
    assert.deepEqual(lane.failures, [], JSON.stringify(lane));
    assert.deepEqual(lane.timedOut?.map((f) => [f.check, f.couldNotRun]), [["task-id-existence", true]]);
    assert.match(lane.timedOut![0]!.firstLine, /the reservation of W1-T9100 could not be read/);
  }
});

test("W1-T18889 criterion 4: a reservation another branch holds and an id that does not exist are still refused", async (t) => {
  const held = filing(t, "run-W1-T1-somebody-else").check(0);
  assert.match(held.output, /W1-T9100 -- reserved by run-W1-T1-somebody-else/);
  const malformed = filing(t, "%zz").check(0);
  assert.match(malformed.output, /holder unreadable \(malformed value for branch\)/);
  const missing = filing(t).check(0, " after W1-T9999");
  assert.match(missing.output, /W1-T9999/);
  const both = filing(t).check(99, " after W1-T9999");
  assert.match(both.output, /could not fetch refs\/rmd-id\/W1-T9100[^]*W1-T9999/);
  for (const [name, read] of Object.entries({ held, malformed, missing, both })) {
    assert.equal(read.status, 1, name);
    for (const lane of await lanesRead(t, read.status, read.output)) {
      assert.deepEqual([lane.ok, lane.failures.map((f) => f.check), lane.timedOut], [false, ["task-id-existence"], undefined], name);
    }
  }
  // One unread row beside a row that was read is a refusal too.
  const row = "  W1-T9101 -- holder unreadable (malformed value for branch) -- holder host=a pid=1 started=x";
  for (const lane of await lanesRead(t, 1, `${filing(t).check(99).output}\n${row}`)) assert.deepEqual([lane.ok, lane.timedOut], [false, undefined]);
});
