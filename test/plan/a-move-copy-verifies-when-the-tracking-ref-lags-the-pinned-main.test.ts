import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { planPrPreflightAtCommitAsync } from "#src/lib/plan-pr-emitter.js";
import { movePlanTask } from "#src/lib/plan-task-move.js";
import { formatReservationAnchorMessage } from "#src/lib/task-id-reservation.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { moveWorld, OPS, PUBLIC, record, shard } from "#test/helpers/plan-move-world.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const gateSpecifier = "#scripts/task-id-existence-check.mjs";
const { verifiedMoveIds } = await import(gateSpecifier);
const ID = "W1-T960", PATH = shard(ID), TRACKING = "refs/remotes/origin/main";
function put(path: string, text: string): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }

function fixture(t: TestContext) {
  const w = moveWorld(t, {}), code = w.pub.clone, ops = w.ops.clone;
  ops.git("config", "user.name", "move fixture");
  ops.git("config", "user.email", "fixture@example.invalid");
  ops.git("remote", "set-url", "origin", `https://github.com/${OPS}.git`);
  const c1 = code.git("rev-parse", TRACKING);
  const writer = gitRepo({ cloneFrom: w.pub.origin.dir, scope: t, kind: "pinned-public-writer" });
  put(join(writer.dir, PATH), record(ID));
  writer.git("add", PATH); writer.git("commit", "-qm", "file the public record");
  writer.git("push", "--quiet", "origin", "HEAD:main");
  const c2 = w.main("public");
  const anchor = writer.git("commit-tree", `${c2}^{tree}`, "-m",
    formatReservationAnchorMessage({ branch: "public-filer", startedAt: new Date().toISOString() }));
  writer.git("push", "--quiet", "origin", `${anchor}:refs/rmd-id/${ID}`);
  // Fetch the pin's objects as the janitor does, without advancing the code root's tracking ref.
  code.git("fetch", "--quiet", "--no-write-fetch-head", w.pub.origin.dir, c2);
  put(join(code.dir, "scripts/task-id-existence-baseline.json"), "[]\n");
  symlinkSync(join(REPO_ROOT, "scripts/task-id-existence-check.mjs"), join(code.dir, "scripts/task-id-existence-check.mjs"));
  const writeCopy = (sha: string, text = record(ID)) => put(join(ops.dir, PATH),
    text.replace(`- id: ${ID}\n`, `- id: ${ID}\n  moved_from: remudero@${sha}\n`));
  const occurrences = new Map([[ID, [{ file: PATH, line: 1 }]]]);
  const verify = (pin?: string) => verifiedMoveIds([ID], occurrences, ops.dir, code.dir, undefined, pin);
  return { w, code, ops, c1, c2, writeCopy, verify };
}

test("W1-T14237 criterion 1: the mover preflight verifies the fetched public pin while the tracking ref lags", async t => {
  const x = fixture(t);
  x.writeCopy(x.c2);
  assert.equal(x.verify().size, 0, "control: an unpinned check refuses the copy ahead of origin/main");
  assert.equal(x.code.git("cat-file", "-t", x.c2), "commit");
  assert.notEqual(x.c1, x.c2);
  // Leave the actual copy to the mover, whose runtime publicCommit must reach the real gate child.
  unlinkSync(join(x.ops.dir, PATH));
  const previous = new Map(Object.keys(x.w.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, x.w.env);
  let preflights = 0;
  const lines: string[] = [];
  try {
    await withGhShim([{ when: `repos/${OPS}/pulls?`, stdout: "[]" }], async () => {
      const status = await movePlanTask(["--public-root", x.code.dir, "--public-commit", x.c2, "--public-repo", PUBLIC,
        "--ops-root", x.ops.dir, "--ops-commit", x.w.main("ops"), "--ops-repo", OPS, "--apply"], {
        graphql: async query => x.w.answer(query), ledger: () => {}, print: line => { lines.push(line); },
        createPull: async () => ({ number: 1, url: `https://github.com/${OPS}/pull/1` }),
        preflight: async (root, commit, pr) => {
          preflights++;
          assert.equal(pr.publicCommit, x.c2, "the mover supplies its caller's pin");
          assert.equal(x.code.git("rev-parse", TRACKING), x.c1);
          const result = await planPrPreflightAtCommitAsync(root, commit, pr, {
            lintPlan: async () => ({ status: 0, output: "fixture lint" }),
            shardCensus: async () => ({ status: 0, output: "fixture census" }), checkProof: async () => 0,
          });
          assert.equal(result.ok, true, JSON.stringify(result));
          assert.deepEqual(result.unreadable, [], "the real task-id check ran and answered");
          return result;
        },
      });
      assert.equal(status, 0, lines.join("\n"));
    });
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  assert.equal(preflights, 1);
  assert.equal(x.code.git("rev-parse", TRACKING), x.c1, "verification never advances the code tracking ref");
});

test("W1-T14237 criterion 2: the caller pin never comes from the copy and invalid pins or changed bytes refuse", t => {
  const x = fixture(t);
  x.writeCopy(x.c2);
  assert.deepEqual([...x.verify(x.c2)], [[ID, x.c2]], "control: the explicit pin verifies ahead of the tracking ref");
  assert.equal(x.verify().size, 0, "without a pin the tracking ref remains authoritative");
  assert.equal(x.verify(x.c1).size, 0, "the copy cannot promote itself past the caller pin");
  const stray = x.code.git("commit-tree", `${x.c2}^{tree}`, "-m", "a commit outside the pinned history");
  x.writeCopy(stray);
  assert.equal(x.verify(x.c2).size, 0, "matching bytes outside the pin's history are refused");
  x.writeCopy(x.c2, record(ID).replace("status: queued", "status: ready"));
  assert.equal(x.verify(x.c2).size, 0, "a changed byte is refused");
  x.writeCopy(x.c2);
  // The caller's pin must name an already-local commit by its full SHA.
  x.code.git("tag", "-am", "tag of the pin", "pin-tag", x.c2);
  for (const pin of ["", "main", x.c2.slice(0, 12), "0".repeat(40), x.c2.toUpperCase(),
    x.code.git("rev-parse", `${x.c2}^{tree}`), x.code.git("rev-parse", "refs/tags/pin-tag")]) {
    assert.equal(x.verify(pin).size, 0, `invalid or absent commit: ${pin}`);
  }
  assert.equal(x.verify().size, 0, "the unpinned path still refuses a copy ahead of the tracking ref");
  assert.equal(x.code.git("rev-parse", TRACKING), x.c1);
});
