import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { LANDING_BRANCH, landFeedback, landFeedbackStatusContent, type LandFeedbackResult } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const RECORD = "plan/feedback/fb-own-record.yaml";
const CONTENT = "id: fb-own-record\nraw: durable record\n";
type Git = (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => string;

/** A checkout whose origin/main takes another pull request's merge right after the landing chose its base commit. */
function movingMain(t: TestContext, onMain: Record<string, string> = {}) {
  const origin = gitRepo({ bare: true });
  const seed = gitRepo();
  seed.addRemote("origin", origin.dir);
  mkdirSync(join(seed.dir, "plan/feedback"), { recursive: true });
  for (const [path, content] of Object.entries(onMain)) {
    writeFileSync(join(seed.dir, path), content);
    seed.git("add", path);
    seed.git("commit", "--quiet", "-m", "chore: a landed record");
  }
  seed.git("push", "--quiet", "origin", "main");
  const root = gitRepo({ cloneFrom: origin.dir });
  t.after(() => { root.cleanup(); seed.cleanup(); origin.cleanup(); });
  const created: string[][] = [];
  const pushes: string[][] = [];
  let moved = false;
  const git: Git = (args, opts) => {
    if (args[0] === "push") pushes.push(args);
    const out = execFileSync("git", ["-C", root.dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: opts?.env ?? process.env });
    if (!moved && args[0] === "rev-parse" && args[1] === "origin/main") {
      moved = true;
      writeFileSync(join(seed.dir, "other-pull-request.txt"), "merged meanwhile\n");
      seed.git("add", "other-pull-request.txt");
      seed.git("commit", "--quiet", "-m", "feat: another pull request");
      seed.git("push", "--quiet", "origin", "main");
      root.git("fetch", "origin", "--quiet");
    }
    return out;
  };
  const gh = (args: string[]): string => {
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "pr" && args[1] === "create") { created.push(args); return "https://github.com/o/r/pull/1"; }
    if (args[0] === "api" && args.includes("PATCH")) return "{}";
    throw new Error(`unexpected gh call: ${JSON.stringify(args)}`);
  };
  const opts = { git, gh, log: () => {}, planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }) };
  const land = (run: () => LandFeedbackResult) => {
    const result = withLiveWritesAllowed(run);
    assert.equal(moved, true, "main moved while the landing was built");
    assert.equal(result.error, undefined);
    return result;
  };
  const landedPaths = () => origin.git("diff", "--name-only", `${LANDING_BRANCH}^`, LANDING_BRANCH).split("\n").filter(Boolean);
  return { root, origin, seed, opts, created, pushes, land, landedPaths };
}

test("W1-T18261 criterion 2: when main moves during a feedback landing with a new record, its commit changes only that record against its parent", (t) => {
  const f = movingMain(t);
  mkdirSync(join(f.root.dir, "plan/feedback"), { recursive: true });
  writeFileSync(join(f.root.dir, RECORD), CONTENT);
  assert.equal(f.land(() => landFeedback(f.root.dir, f.opts)).landed, true);
  assert.deepEqual(f.landedPaths(), [RECORD]);
});

test("W1-T18261 criterion 3: a content landing built while main moves changes only its own record against its parent", (t) => {
  const f = movingMain(t);
  assert.equal(f.land(() => landFeedbackStatusContent(f.root.dir, RECORD, CONTENT, f.opts)).landed, true);
  assert.deepEqual(f.landedPaths(), [RECORD]);
});

test("W1-T18261 criterion 1: when main moves during a feedback landing with nothing new, nothing is pushed and no pull request is opened", (t) => {
  const f = movingMain(t, { [RECORD]: CONTENT });
  writeFileSync(join(f.root.dir, RECORD), "id: [not a record\n");
  const result = f.land(() => landFeedback(f.root.dir, f.opts));
  assert.deepEqual(result.refused?.map((r) => r.path), [RECORD], "the only changed record is refused");
  assert.equal(result.landed, false);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.pushes, []);
});

test("W1-T18261 criterion 4: invariant:retry-reads-fresh-main — a rebuild after a lost lease builds from the main it then finds", (t) => {
  const f = movingMain(t);
  mkdirSync(join(f.root.dir, "plan/feedback"), { recursive: true });
  writeFileSync(join(f.root.dir, RECORD), CONTENT);
  let refused = 0;
  const git: Git = (args, opts) => {
    if (args[0] === "push" && refused++ === 0) {
      f.seed.git("commit", "--quiet", "--allow-empty", "-m", "feat: one more merge");
      f.seed.git("push", "--quiet", "origin", "main");
      throw new Error("[rejected] (stale info)");
    }
    return f.opts.git(args, opts);
  };
  assert.equal(f.land(() => landFeedback(f.root.dir, { ...f.opts, git })).landed, true);
  assert.equal(refused, 2, "the first push lost its lease and the second one landed");
  assert.equal(f.origin.git("rev-parse", `${LANDING_BRANCH}^`), f.origin.git("rev-parse", "main"));
  assert.deepEqual(f.landedPaths(), [RECORD]);
});
