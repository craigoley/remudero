/**
 * The shared feedback landing takes every waiting note in one pull request. One rewritten note whose new lines were all
 * longer than a proof may be kept a proof that main passes too, so the whole landing was refused for seven hours.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { filesRefusedByName, landFeedback, landingFragmentProof, LANDING_BRANCH } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planPrPreflightAtCommit, type PlanPrPreflightChecks, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOTE = "plan/feedback/attachments/note.txt";
const OTHER = "plan/feedback/attachments/other.txt";
const LONG = "  reason: the reviewer read the change again (run 12, job 34) and found the same gap in [the second] caller. ".repeat(3);

/** Hits of a `grep:` proof by the executor's own grep. */
function hits(proof: string, text: string): number {
  const m = /^grep: (.+) in (\S+)$/.exec(proof);
  assert.ok(m, `not a grep proof: ${proof}`);
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}landing-fragment-`));
  try {
    writeFileSync(join(dir, "f"), text);
    const r = spawnSync("grep", ["-arn", "--", m[1], join(dir, "f")], { encoding: "utf8" });
    assert.ok(r.status === 0 || r.status === 1, `grep could not run ${m[1]}: ${r.stderr}`);
    return r.stdout.split("\n").filter(Boolean).length;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** check-proof's answer for a `grep:` proof: 1 when the tree misses, 5 when origin/main matches too. */
function checkProof(cwd: string, proof: string): number {
  const m = /^grep: (.+) in (\S+)$/.exec(proof.trim());
  if (!m) return 2;
  if (!existsSync(join(cwd, m[2])) || hits(proof, readFileSync(join(cwd, m[2]), "utf8")) === 0) return 1;
  const main = spawnSync("git", ["-C", cwd, "show", `origin/main:${m[2]}`], { encoding: "utf8" });
  return main.status === 0 && hits(proof, main.stdout) > 0 ? 5 : 0;
}

const GREEN = { status: 0, output: "" };
const checks: PlanPrPreflightChecks = { lintPlan: () => GREEN, taskIdExistence: () => GREEN, shardCensus: () => GREEN, checkProof };

/** An origin whose main holds `files`, a clone of it, and one landing of what the clone's disk holds. */
function landingOf(files: Record<string, string>, kind: string, run: PlanPrPreflightChecks = checks) {
  const seed = gitRepo({ kind: `${kind}-seed` });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(seed.dir, rel)), { recursive: true });
    writeFileSync(join(seed.dir, rel), text);
  }
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "chore: seed");
  const origin = gitRepo({ bare: true, kind: `${kind}-origin` });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "-q", "origin", "HEAD:main");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: `${kind}-clone` });
  const bodies: string[] = [];
  const gh = (args: string[]): string => {
    if (args[1] === "create") { bodies.push(args[args.indexOf("--body") + 1]); return "https://github.com/o/r/pull/7\n"; }
    return "[]";
  };
  let preflights = 0;
  return {
    bodies,
    preflights: () => preflights,
    write: (rel: string, text: string) => { mkdirSync(dirname(join(clone.dir, rel)), { recursive: true }); writeFileSync(join(clone.dir, rel), text); },
    disk: (rel: string) => readFileSync(join(clone.dir, rel), "utf8"),
    pushed: (rel: string) => {
      const r = spawnSync("git", ["-C", origin.dir, "show", `${LANDING_BRANCH}:${rel}`], { encoding: "utf8" });
      return r.status === 0 ? r.stdout : undefined;
    },
    heads: () => execFileSync("git", ["-C", origin.dir, "for-each-ref", "--format=%(refname:short)", "refs/heads"], { encoding: "utf8" }).split("\n").filter(Boolean).sort(),
    land: () => withLiveWritesAllowed(() => landFeedback(clone.dir, {
      gh, log: () => {},
      planPrPreflight: (sha: string, pr: { title: string; body: string }) => (preflights++, planPrPreflightAtCommit(clone.dir, sha, pr, run)),
    })),
  };
}

test("W1-T19071 criterion 1: a rewritten note whose new lines are all too long gets a proof that main misses, and it lands", () => {
  const f = landingOf({ [NOTE]: `kept\n${LONG}old\n` }, "long-line");
  f.write(NOTE, `kept\n${LONG}new wording\n`);
  const r = f.land();
  assert.equal(r.landed, true, JSON.stringify(r));
  assert.equal(r.pushed, true);
  assert.equal(f.pushed(NOTE), `kept\n${LONG}new wording\n`);
  assert.equal(f.preflights(), 1);
});

test("W1-T19071 criterion 1: the piece is found wherever the line changed, and it is matched as plain text", () => {
  const at = (base: string | undefined, head: string) => landingFragmentProof(NOTE, { base: () => base, head: () => head });
  const long = Array.from({ length: 120 }, (_, i) => `w${i}`).join(" ");
  for (let i = 0; i < 119; i += 7) {
    const head = `${long.replace(`w${i} `, `w${i} a.b*(c)$ `)}\n`;
    const proof = at(`${long}\n`, head);
    assert.ok(proof, `no piece for a change at word ${i}`);
    assert.equal(hits(proof, head), 1);
    assert.equal(hits(proof, `${long}\n`), 0);
    assert.equal(hits(proof, head.replace("a.b*(c)$", "aXbb(c)$")), 0, "a dot and a star stand for themselves");
  }
  assert.equal(hits(at("a\n", "a\nback\\slash [x] ^caret and more\n")!, "a\nback\\slash [x] ^caret and more\n"), 1);
  assert.equal(at(undefined, "new\n"), undefined, "a new file keeps its template proof");
  assert.equal(at("a\nb\n", "a\n"), undefined, "a deletion adds no text to name");
  assert.equal(at("a\nb\n", "b\na\n"), undefined, "nor does a reorder");
});

test("W1-T19071 criterion 2: a note the preflight refuses by name waits alone and the others land without it", () => {
  const f = landingOf({ [NOTE]: "kept\ndropped\n" }, "refused-note");
  f.write(NOTE, "kept\n"); // a deletion only: no proof can tell it from main
  f.write(OTHER, "a waiting note\n");
  const r = f.land();
  assert.equal(r.landed, true, JSON.stringify(r));
  assert.deepEqual(r.files, [OTHER]);
  assert.equal(f.pushed(OTHER), "a waiting note\n");
  assert.equal(f.pushed(NOTE), "kept\ndropped\n", "main's copy is untouched");
  assert.equal(f.disk(NOTE), "kept\n", "the refused note still waits on disk");
  assert.deepEqual(r.refused?.map((x) => x.path), [NOTE]);
  assert.match(r.refused?.[0].reason ?? "", /preflight refused.*proof-discrimination/);
  assert.equal(f.bodies.length, 1);
  assert.doesNotMatch(f.bodies[0], /note\.txt/);
});

test("W1-T19071 criterion 3: a refusal that names no single note, or every note, still lands nothing", () => {
  const alone = landingOf({ [NOTE]: "kept\ndropped\n" }, "refused-alone");
  alone.write(NOTE, "kept\n");
  assert.equal(alone.land().landed, false);
  assert.deepEqual(alone.heads(), ["main"]);

  const lint = landingOf({ [NOTE]: "kept\ndropped\n" }, "refused-lint", { ...checks, lintPlan: () => ({ status: 1, output: "✗ W1-T1: 1 violation(s)" }) });
  lint.write(NOTE, "kept\n");
  lint.write(OTHER, "a waiting note\n");
  const r = lint.land();
  assert.equal(r.landed, false);
  assert.match(r.error ?? "", /preflight refused/);
  assert.deepEqual(lint.heads(), ["main"]);
});

test("W1-T19071 criterion 2: only a refusal wholly about some of the landing's own files names them", () => {
  const red = (proof: string) => `PR-body proof ${JSON.stringify(proof)} passes at origin/main too`;
  const of = (...lines: string[]): PlanPrPreflightResult["failures"] => [{ check: "proof-discrimination", firstLine: lines[0], lines }];
  const files = [NOTE, OTHER, "plan/feedback/third.yaml"];
  assert.deepEqual(filesRefusedByName(of(red(`grep: . in ${NOTE}`), red(`grep: . in ${OTHER}`)), files), [NOTE, OTHER]);
  assert.deepEqual(filesRefusedByName(of(red(`grep: . in ${NOTE}`), red("grep: . in plan/tasks.d/x.yaml")), files), []);
  assert.deepEqual(filesRefusedByName(of(red(`grep: . in ${NOTE}`), "no proof is named here"), files), []);
  assert.deepEqual(filesRefusedByName(of(red(`grep: . in ${NOTE}`)), [NOTE]), []);
});
