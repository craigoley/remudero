/**
 * W1-T17561: a plan filing whose review lint fails only on proof-scope, for a file the head holds, gets that file
 * declared. The lint is the production entry the review runs, scripts/lint-plan-offline.mjs, as a child process over a
 * real git checkout, and the repair reads, writes and commits in that checkout as the sweep does.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { parse as parseYaml } from "yaml";

import { repairDraftedFragment, type DraftRepairFacts } from "#src/lib/draft-repair.js";
import { repairPlanFilingLint } from "#src/lib/plan-filing-lint-repair.js";
import type { PlanLintOutcome } from "#src/lib/review.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SHARD = "plan/tasks.d/ZZ-T7-high-scores.yaml";
const made: GitRepo[] = [];
after(() => { for (const repo of made) repo.cleanup(); });

/** A filing as the expand planner writes it: one build criterion, and guards that grep files the task only reads. */
function shard(guards: string[], files = ["src/lib/scores.ts", "test/scores.test.ts"]): string {
  const slugs = guards.map((_, i) => `kept-${i + 1}`);
  return [
    "- id: ZZ-T7", '  title: "The arcade keeps a high score table"', "  repo: remudero", "  depends_on: []", "  type: implement",
    "  verify: auto", "  priority: 1", "  risk: low", "  status: queued", "  attempts: 0", "  budget_usd: 1",
    '  origin: "expand:fixture"', "  design: |", "    Record each score as the game ends.",
    ...slugs.map((slug) => `    INVARIANT ${slug}: the page this task reads keeps its text.`),
    "  files:", ...files.map((file) => `    - ${file}`),
    "  acceptance:", '    - claim: "a finished game adds its score to the table"', '      proof: "unit test: test/scores.test.ts"',
    ...guards.flatMap((proof, i) => [`    - claim: "invariant:${slugs[i]} the page keeps its text"`, "      kind: guard", `      proof: ${JSON.stringify(proof)}`]),
    "",
  ].join("\n");
}

function filing(shardText: string): { repo: GitRepo; base: string } {
  const repo = gitRepo({ kind: "proof-scope-filing" });
  made.push(repo);
  repo.addRemote("origin", "https://github.com/fixture-owner/remudero.git");
  const put = (rel: string, text: string): void => {
    mkdirSync(dirname(join(repo.dir, rel)), { recursive: true });
    writeFileSync(join(repo.dir, rel), text);
  };
  put("plan/tasks.yaml", "[]\n");
  put("src/lib/scores.ts", "export const scores: number[] = [];\n");
  put("app/layout.tsx", "export const metadata = { title: 'Arcade' };\n");
  put("app/[game]/page.tsx", "export const dynamicParams = false;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "base");
  const base = repo.git("rev-parse", "HEAD");
  put(SHARD, shardText);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "chore(plan): file ZZ-T7");
  return { repo, base };
}

/** The review's lint, its printed report read back as run-task's planLintOutcomeFromOutput reads it. */
function reviewLint(repo: GitRepo, base: string): PlanLintOutcome {
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(REPO_ROOT, "scripts/lint-plan-offline.mjs"),
    "--plan", join(repo.dir, "plan/tasks.yaml"), "--base", base, "--repo-root", repo.dir], {
    cwd: repo.dir, encoding: "utf8", timeout: 240_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  assert.equal(child.error, undefined, "the lint child completes");
  const output = `${child.stdout}\n${child.stderr}`;
  const checked = Number(/rmd lint-plan: (\d+) task\(s\) checked/.exec(output)?.[1]);
  assert.equal(checked, 1, output);
  const violations: string[] = [];
  let id = "";
  for (const line of output.split("\n")) {
    id = /^✗ (\S+): \d+ violation\(s\)/.exec(line)?.[1] ?? id;
    const row = /^ {4}\[([^\]]+)\] (.*)$/.exec(line);
    if (row) violations.push(`${id} [${row[1]}] ${row[2]}`);
  }
  assert.equal(child.status, violations.length === 0 ? 0 : 1, output);
  return { ran: true, label: "lint-plan", checked, violations };
}

function factsOf(repo: GitRepo): Pick<DraftRepairFacts, "pathExists" | "pathIsDirectory"> {
  return {
    pathExists: (path) => existsSync(join(repo.dir, path)),
    pathIsDirectory: (path) => statSync(join(repo.dir, path), { throwIfNoEntry: false })?.isDirectory() === true,
  };
}

async function repair(repo: GitRepo, base: string, lint = async () => reviewLint(repo, base)) {
  const pushed: string[] = [];
  const outcome = await repairPlanFilingLint({
    headSha: repo.git("rev-parse", "HEAD"),
    changedShards: async () => [SHARD],
    read: async (path) => readFileSync(join(repo.dir, path), "utf8"),
    write: async (path, text) => writeFileSync(join(repo.dir, path), text),
    facts: factsOf(repo),
    lint,
    commit: async (message, paths) => {
      repo.git("add", "--", ...paths);
      repo.git("commit", "-qm", message);
      return repo.git("rev-parse", "HEAD");
    },
    push: async (sha) => { pushed.push(sha); },
  });
  return { outcome, pushed };
}

const filesIn = (text: string): string[] => (parseYaml(text) as Array<{ files: string[] }>)[0].files;
const DECLARED = ["src/lib/scores.ts", "test/scores.test.ts"];
const PROOF_SCOPE = [{ check: "proof-scope" }];

const TWO_PAGES = shard(["grep: export const metadata in app/layout.tsx", "grep: export const dynamicParams in app/[game]/page.tsx"]);

test("W1-T17561 criterion 1: a filing that fails only on proof-scope for files the head holds gets them declared, committed and pushed", async () => {
  const before = TWO_PAGES.replace("  risk: low\n", "  risk: high\n  band_meaning: span\n");
  const { repo, base } = filing(before);
  const filed = repo.git("rev-parse", "HEAD");
  const first = reviewLint(repo, base);
  assert.ok(first.ran);
  assert.equal(first.violations.length, 2, first.violations.join("\n"));
  for (const violation of first.violations) assert.match(violation, /^ZZ-T7 \[proof-scope\] .* Add "app\/[^"]+" to files:/);

  const { outcome, pushed } = await repair(repo, base);
  const head = repo.git("rev-parse", "HEAD");
  assert.deepEqual(outcome, { outcome: "pushed", headSha: head, checks: ["proof-scope"], repaired: ["proof-scope:ZZ-T7"] });
  assert.deepEqual(pushed, [head]);
  assert.equal(repo.git("rev-parse", "HEAD~1"), filed, "one commit on the filing");
  assert.equal(repo.git("diff", "--name-only", filed, head), SHARD);
  const text = repo.git("show", `HEAD:${SHARD}`);
  assert.deepEqual(filesIn(text), [...DECLARED, "app/layout.tsx", "app/[game]/page.tsx"]);
  assert.equal(text.replace('    - app/layout.tsx\n    - "app/[game]/page.tsx"\n', ""), before.trim(), "no other byte of the shard moves");
  assert.deepEqual(reviewLint(repo, base), { ran: true, label: "lint-plan", checked: 1, violations: [] });
});

test("W1-T17561 criterion 2: invariant:absent-path-not-declared, a proof naming a path the head does not hold is still declined and never declared", async () => {
  const absentText = shard(["grep: metadata in app/missing.tsx"]);
  const { repo, base } = filing(absentText);
  const filed = repo.git("rev-parse", "HEAD");
  // The other checks an absent path raises are not this test's: the repair sees the lint's proof-scope rows alone.
  const scopeRows = (from: GitRepo, at: string) => async (): Promise<PlanLintOutcome> => {
    const all = reviewLint(from, at);
    return all.ran ? { ...all, violations: all.violations.filter((v) => v.includes(" [proof-scope] ")) } : all;
  };
  const absent = await repair(repo, base, scopeRows(repo, base));
  assert.deepEqual(absent.outcome, { outcome: "declined", reason: "draft repair changed no shard", checks: ["proof-scope"] });
  assert.deepEqual(absent.pushed, []);
  assert.equal(repo.git("rev-parse", "HEAD"), filed, "nothing is committed");
  assert.equal(readFileSync(join(repo.dir, SHARD), "utf8"), absentText);

  // One held path beside an absent one: the re-lint still names the absent one, so nothing is pushed or declared for it.
  const mixed = filing(shard(["grep: metadata in app/layout.tsx", "grep: metadata in app/missing.tsx"]));
  const half = await repair(mixed.repo, mixed.base, scopeRows(mixed.repo, mixed.base));
  assert.match(half.outcome.outcome === "declined" ? half.outcome.reason : "",
    /still fails lint-plan: ZZ-T7 \[proof-scope\] .*"app\/missing\.tsx" does not exist in the tree/);
  assert.deepEqual(half.pushed, []);
  assert.deepEqual(filesIn(readFileSync(join(mixed.repo.dir, SHARD), "utf8")), [...DECLARED, "app/layout.tsx"]);
});

test("W1-T17561 criterion 2: a sizing block the declared files raise still declines the repair, and nothing is pushed", async () => {
  const { repo, base } = filing(TWO_PAGES);
  const { outcome, pushed } = await repair(repo, base);
  assert.match(outcome.outcome === "declined" ? outcome.reason : "", /^the repaired commit still fails lint-plan: ZZ-T7 \[sizing\] /);
  assert.deepEqual(pushed, []);
});

test("W1-T17561 criterion 2: a path that leaves the repository, that no commit holds, or that the fleet cannot push, is never declared", () => {
  // Every path here reads as present, so only the path's own shape can refuse it.
  const facts: DraftRepairFacts = { pathExists: () => true, pathIsDirectory: (path) => path === "app", expectedTestPath: () => "" };
  for (const path of ["../outside/secret.ts", "app/../../outside.ts", "/etc/hosts", "./app/layout.tsx", "app//layout.tsx", "app\\..\\x.ts",
    ".git/config", "node_modules/yaml/package.json", ".github/workflows/ci.yml", "app/"]) {
    const text = shard([`grep: metadata in ${path}`]);
    assert.deepEqual(repairDraftedFragment(text, PROOF_SCOPE, facts), { fragmentYaml: text, repaired: [] }, path);
  }
  // A claim that quotes the lint's own words cannot name a path.
  const quoting = shard(["grep: metadata in app/missing.tsx"])
    .replace("the page keeps its text", String.raw`x\") proof names \"app/layout.tsx\", which is OUTSIDE this`);
  assert.deepEqual(repairDraftedFragment(quoting, PROOF_SCOPE, { ...facts, pathExists: (path) => path === "app/layout.tsx" }).repaired, []);
});

test("W1-T17561 criterion 2: every other check keeps its remedy beside proof-scope", () => {
  const facts: DraftRepairFacts = { pathExists: (path) => path === "app/layout.tsx", pathIsDirectory: () => false, expectedTestPath: () => "" };
  const text = shard(["grep: metadata in app/layout.tsx"]);
  assert.deepEqual(repairDraftedFragment(text, [{ check: "call-site" }], facts), { fragmentYaml: text, repaired: [] }, "only its own check adds a file");

  // Two fixers append to one list: the created file, then the proof's file, in block and in flow style.
  const creates = text.replace("    Record each", "    CREATES: docs/scores.md\n    Record each");
  const flow = creates.replace("  files:\n    - src/lib/scores.ts\n    - test/scores.test.ts\n", "  files: [src/lib/scores.ts, test/scores.test.ts]\n");
  for (const source of [creates, flow]) {
    const both = repairDraftedFragment(source, [{ check: "created-path-undeclared" }, ...PROOF_SCOPE], facts);
    assert.deepEqual(both.repaired, ["created-path:ZZ-T7", "proof-scope:ZZ-T7"]);
    assert.deepEqual(filesIn(both.fragmentYaml), [...DECLARED, "docs/scores.md", "app/layout.tsx"]);
    assert.deepEqual(repairDraftedFragment(both.fragmentYaml, PROOF_SCOPE, facts).repaired, [], "a second pass changes nothing");
  }

  // The grep-target fixer aims a proof with no target at the ONE file the task declared, so it must not see the added one.
  const aimed = repairDraftedFragment(shard(["grep: the score table", "grep: metadata in app/layout.tsx"]),
    [{ check: "proof-dialect" }, ...PROOF_SCOPE], facts);
  assert.deepEqual(aimed.repaired, ["grep-target:ZZ-T7", "proof-scope:ZZ-T7"]);
  assert.match(aimed.fragmentYaml, /proof: "grep: the score table in src\/lib\/scores\.ts"/);
});
