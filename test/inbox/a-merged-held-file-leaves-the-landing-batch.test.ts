import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { landingIdentity, landTaskFilesAsync, stagedTaskFiles, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { formatReservationAnchorMessage, taskIdReservationRef } from "#src/lib/task-id-reservation.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TARGET = { owner: "acme", repo: "remudero" };
const PR = "https://github.com/acme/remudero/pull/1";
const ID = "W1-T97993";
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const proof = (id: string, path: string): string => `grep: id: ${id} in ${path}`;
const stale = (namedProof: string): string => `PR-body proof ${JSON.stringify(namedProof)} passes at origin/main too`;
const red = (check: "proof-discrimination" | "pr-title", firstLine: string, lines?: string[]): PlanPrPreflightResult => ({
  ok: false, unreadable: [], failures: [{ check, firstLine, lines }],
});

function taskFile(id: string): TaskFileInput {
  const relPath = `plan/tasks.d/${id}-fixture.yaml`;
  return {
    relPath, content: `- id: ${id}\n  repo: remudero\n  status: queued\n  attempts: 0\n`,
    newFile: true, claim: `file ${id}`, proof: proof(id, relPath),
  };
}

function world(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "landed-while-judged");
  const files = [taskFile(ID), taskFile("W1-T97994"), taskFile("W1-T97995")] as const;
  const { origin, clone } = originWithClone(join(root, "clone"), {
    scope: t, seed: { "plan/tasks.yaml": "[]\n", "fixture-id.txt": `${root}\n` },
  });
  const writer = gitRepo({ scope: t, cloneFrom: origin.dir });
  const { branch } = landingIdentity({ family: "task-files", targetRepository: TARGET, sourceRepository: TARGET });
  const ref = taskIdReservationRef(ID);
  const anchor = origin.git("commit-tree", "main^{tree}", "-m",
    formatReservationAnchorMessage({ branch, startedAt: "2026-12-27T00:00:00Z" }));
  origin.git("update-ref", ref, anchor);
  const mainReads: string[] = [];
  const judged: Array<{ paths: string[]; reads: number }> = [];
  const setAsideIds: unknown[] = [];
  const land = (inputs: TaskFileInput[], stageOnly: boolean, preflight: (paths: string[]) => PlanPrPreflightResult) =>
    withLiveWritesAllowed(() => landTaskFilesAsync(clone.dir, inputs, {
      stateRoot: root, targetRepository: TARGET, sourceRepository: TARGET, stageOnly,
      gitAsync: async (args, opts) => {
        const out = execFileSync("git", ["-C", clone.dir, ...args], { encoding: "utf8", env: opts?.env, stdio: "pipe" });
        if (args[0] === "rev-parse" && args[1] === "origin/main") mainReads.push(out.trim());
        return out;
      },
      gh: args => args[1] === "create" ? PR : "[]",
      log: (step, fields) => {
        if (step === "task_files_landing.set_aside") {
          assert.ok(fields);
          setAsideIds.push(fields.id_release);
        }
      },
      planPrPreflight: async (_sha, pr) => {
        const paths = files.filter(file => pr.body.includes(file.proof)).map(file => file.relPath);
        if (paths.length > 0) judged.push({ paths, reads: mainReads.length });
        return preflight(paths);
      },
    }));
  const merge = (...edits: Array<Pick<TaskFileInput, "relPath" | "content">>): string => {
    for (const { relPath, content } of edits) {
      const abs = join(writer.dir, relPath);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    writer.git("add", "-A");
    writer.git("commit", "-qm", "chore: a concurrent writer updates main");
    writer.git("push", "--quiet", "origin", "HEAD:main");
    return writer.git("rev-parse", "HEAD");
  };
  return {
    files, mainReads, judged, merge, setAsideIds, anchor,
    reservation: () => origin.git("for-each-ref", "--format=%(objectname)", ref),
    staged: () => stagedTaskFiles(root).map(file => file.relPath),
    pendingBytes: (path: string) => [path, `${path}.meta.json`].map(rel => existsSync(join(root, "state/task-files-landing-pending", rel))),
    stage: async (count: number = files.length) => {
      const staged = await land(files.slice(0, count), true, () => GREEN);
      assert.deepEqual(staged.waiting, files.slice(0, count).map(file => file.relPath), staged.error);
      mainReads.length = 0;
      judged.length = 0;
      return merge({ relPath: "README.md", content: "main moved after staging\n" });
    },
    flush: (preflight: (paths: string[]) => PlanPrPreflightResult) => land([], false, preflight),
  };
}

test("W1-T14205 criterion 1: a staged file that landed during preflight leaves the batch before the remainder is judged", async t => {
  const w = world(t);
  const [first, second, third] = w.files;
  const paths = w.files.map(file => file.relPath);
  const before = await w.stage();
  let after: string | undefined;
  const result = await w.flush(named => {
    if (named.length === paths.length) after = w.merge(first);
    return named.includes(first.relPath) ? red("proof-discrimination", stale(first.proof)) : GREEN;
  });
  assert.ok(after);
  assert.deepEqual(result.setAside, [], result.error);
  assert.deepEqual(w.judged, [{ paths, reads: 1 }, { paths: [second.relPath, third.relPath], reads: 2 }]);
  assert.deepEqual(w.mainReads, [before, after, after]);
  assert.deepEqual(result.landed, [second.relPath, third.relPath]);
  assert.equal(result.pushed, true);
  assert.deepEqual(w.staged(), result.landed);
  assert.deepEqual(w.pendingBytes(first.relPath), [false, false]);
  assert.equal(w.reservation(), w.anchor);
});

test("the refresh clears the whole batch when main holds every staged blob", async t => {
  const w = world(t);
  const [first, second] = w.files;
  const before = await w.stage(2);
  let after: string | undefined;
  const result = await w.flush(() => {
    after = w.merge(first, second);
    return red("proof-discrimination", stale(first.proof));
  });
  assert.ok(after);
  assert.deepEqual(w.mainReads, [before, after]);
  assert.deepEqual(w.judged, [{ paths: [first.relPath, second.relPath], reads: 1 }]);
  assert.deepEqual(result, { landed: [], waiting: [], refused: [], setAside: [], pushed: false });
  assert.deepEqual(w.staged(), []);
});

test("W1-T14205 criterion 2: only a named staged proof triggers the refresh and the retried batch gets no second refresh", async t => {
  for (const refusal of ["other path", "other check", "staged proof"] as const) await t.test(refusal, async t => {
    const w = world(t);
    const [first, second, third] = w.files;
    const paths = w.files.map(file => file.relPath);
    const otherProof = proof(ID, `plan/tasks.d/${ID}-other.yaml`);
    const before = await w.stage();
    let after: string | undefined;
    const result = await w.flush(named => {
      if (named.length === paths.length) {
        after = w.merge(first);
        if (refusal === "other path") return red("proof-discrimination", stale(otherProof));
        if (refusal === "other check") return red("pr-title", "title does not match the landing title");
        return red("proof-discrimination", stale(otherProof), [stale(first.proof)]);
      }
      if (named.length === 2) {
        w.merge(second);
        return red("proof-discrimination", stale(second.proof));
      }
      return GREEN;
    });
    assert.ok(after);
    assert.deepEqual(w.mainReads, refusal === "staged proof" ? [before, after] : [before]);
    assert.deepEqual(w.judged.map(judgment => judgment.paths), refusal === "staged proof"
      ? [paths, [second.relPath, third.relPath], [second.relPath], [third.relPath]]
      : [paths, [first.relPath], [second.relPath], [third.relPath]]);
    assert.match(result.error ?? "", /each file passes the plan preflight alone and the batch fails/);
    assert.deepEqual(result.setAside, []);
  });
});

test("W1-T14205 criterion 3: a live refusal still sets the file aside and settles its reservation", async t => {
  for (const filed of ["unfiled", "elsewhere on main", "different blob at the same path"] as const) await t.test(filed, async t => {
    const w = world(t);
    const [first] = w.files;
    const before = await w.stage(1);
    let after: string | undefined;
    const result = await w.flush(named => {
      if (named.length === 0) return GREEN;
      if (filed === "elsewhere on main") after = w.merge({ relPath: `plan/tasks.d/${ID}-elsewhere.yaml`, content: first.content });
      if (filed === "different blob at the same path") after = w.merge({ ...first, content: `${first.content}  note: written on main\n` });
      return red("proof-discrimination", stale(first.proof));
    });
    assert.deepEqual(result.setAside.map(file => file.path), [first.relPath], result.error);
    assert.equal(result.setAside[0]?.failures?.[0]?.firstLine, stale(first.proof));
    assert.deepEqual(w.staged(), []);
    assert.deepEqual(w.setAsideIds, [filed === "unfiled" ? "released" : "kept_main_holds_path"]);
    assert.equal(w.reservation(), filed === "unfiled" ? "" : w.anchor);
    assert.deepEqual(w.mainReads, [before, after ?? before, after ?? before]);
  });
});
