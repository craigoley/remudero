import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { landingIdentity, landTaskFilesAsync, taskFilesLandingBranchAsync, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { formatReservationAnchorMessage, taskIdReservationRef } from "#src/lib/task-id-reservation.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";

const TARGET = { owner: "acme", repo: "remudero-ops" };
const ID = "W1-T97989";
const PATH = `plan/tasks.d/${ID}-fixture.yaml`;
const OTHER_PATH = `plan/tasks.d/${ID}-merged.yaml`;
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const RED: PlanPrPreflightResult = { ok: false, failures: [{ check: "proof-discrimination", firstLine: "fixture refusal" }], unreadable: [] };
const record = (id: string): string => `- id: ${id}\n  repo: remudero\n  status: queued\n  attempts: 0\n`;
const input = (id = ID, relPath = PATH): TaskFileInput => ({
  relPath, content: record(id), newFile: true, claim: `file ${id}`, proof: `grep: id: ${id} in ${relPath}`,
});

async function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-landing-main-again-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  writeFileSync(planDestinationPath(join(root, "state")), JSON.stringify({ repository: `${TARGET.owner}/${TARGET.repo}`, kinds: ["task"] }));
  const target = originWithClone(join(root, "repos", TARGET.repo), { scope: t, seed: { "plan/tasks.yaml": "[]\n", "world.txt": root, "fixture-id.txt": root } });
  const publicRepo = originWithClone(join(root, "public"), { scope: t });
  const branch = await taskFilesLandingBranchAsync(TARGET);
  const anchor = publicRepo.origin.git("commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-m",
    formatReservationAnchorMessage({ branch, startedAt: "2026-12-22T00:00:00Z" }));
  publicRepo.origin.git("update-ref", taskIdReservationRef(ID), anchor);
  const firstMain = target.clone.git("rev-parse", "origin/main");
  let newestMain = firstMain;
  let refusing = false;
  let onRefusal: (() => void) | undefined;
  let fault: ((args: string[]) => boolean) | undefined;
  let deafTo: string | undefined;
  let github: ((args: string[]) => string) | undefined;
  let newerLanding = "";
  let reads = 0;
  const calls: string[][] = [];
  const preflights: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const git = async (args: string[], opts?: { env?: NodeJS.ProcessEnv }): Promise<string> => {
    calls.push(args);
    if (args[0] === "rev-parse" && args[1] === "origin/main") reads++;
    if (fault?.(args)) throw Object.assign(new Error(`fixture: git ${args[0]} cannot read main`), { code: 128 });
    return execFileSync("git", ["-C", target.clone.dir, ...args], { encoding: "utf8", env: opts?.env ?? process.env, stdio: "pipe" });
  };
  const land = (inputs: TaskFileInput[], stageOnly = false) => withLiveWritesAllowed(() => landTaskFilesAsync(target.clone.dir, inputs, {
    stateRoot: root, targetRepository: TARGET, sourceRepository: { owner: "acme", repo: "remudero" },
    stageOnly, gitAsync: git,
    reservationGitAsync: async args => publicRepo.clone.git(...args),
    gh: args => github ? github(args) : args[1] === "create" ? "https://github.com/acme/remudero-ops/pull/1" : "[]",
    log: (step, fields) => {
      if (step === deafTo) throw new Error("fixture: the ledger is full");
      rows.push({ step, ...fields });
    },
    planPrPreflight: async (sha, pr) => {
      preflights.push(sha);
      if (refusing && pr.body.includes(PATH)) {
        onRefusal?.();
        onRefusal = undefined;
        return RED;
      }
      return GREEN;
    },
  }));
  return {
    anchor, firstMain, calls, preflights, rows, land,
    get reads() { return reads; },
    get newestMain() { return newestMain; },
    ref: () => publicRepo.origin.git("for-each-ref", "--format=%(objectname)", taskIdReservationRef(ID)),
    refuse: (during?: () => void) => { refusing = true; onRefusal = during; },
    fail: (predicate: (args: string[]) => boolean) => { fault = predicate; },
    github: (answer: (args: string[]) => string) => { github = answer; },
    deaf: (step: string) => { deafTo = step; },
    get newerLanding() { return newerLanding; },
    /** Another writer's commit on the landing branch, made in the origin so this clone has not seen it. */
    pushLanding: () => {
      const tip = target.origin.git("rev-parse", `refs/heads/${branch}`);
      newerLanding = target.origin.git("commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "chore: a newer landing");
      target.origin.git("update-ref", `refs/heads/${branch}`, newerLanding);
    },
    landingTip: () => target.origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`),
    originMain: () => target.origin.git("rev-parse", "refs/heads/main"),
    merge: (files: Record<string, string>) => {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(target.clone.dir, path)), { recursive: true });
        writeFileSync(join(target.clone.dir, path), content);
      }
      target.clone.git("add", "-A");
      target.clone.git("-c", `user.name=${GIT_REPO_FIXTURE_IDENTITY.name}`, "-c", `user.email=${GIT_REPO_FIXTURE_IDENTITY.email}`,
        "commit", "--quiet", "-m", "chore: merge a task while preflight runs");
      target.clone.git("push", "--quiet", "origin", "HEAD:main");
      newestMain = target.clone.git("rev-parse", "HEAD");
    },
    parent: (sha: string) => target.clone.git("rev-parse", `${sha}^`),
    blob: (sha: string, path: string) => target.clone.git("show", `${sha}:${path}`),
  };
}

test("W1-T17989 criterion 1: a new task file that merges while a landing is running keeps its reservation when that landing sets it aside", async t => {
  for (const path of [PATH, OTHER_PATH]) await t.test(path, async t => {
    const w = await world(t);
    assert.deepEqual((await w.land([input()], true)).waiting, [PATH]);
    w.merge({ "world.txt": "main moves after staging\n" });
    w.refuse(() => w.merge({ [path]: record(ID) }));
    const result = await w.land([]);
    assert.deepEqual(result.setAside.map(r => r.path), [PATH]);
    const row = w.rows.find(r => r.step === "task_files_landing.set_aside");
    assert.equal(row?.id_release, "kept_main_holds_path");
    assert.equal(row?.reserved_id, ID);
    assert.match(String(row?.id_release_detail), path === PATH ? /origin\/main holds/ : /a task file on origin\/main declares/);
    assert.equal(w.ref(), w.anchor);
    assert.equal(w.rows.some(r => r.step === "task_id.reservation_released"), false);
  });
});

test("W1-T17989 criterion 2: a second read of main that fails keeps the reservation and says so", async t => {
  for (const operation of ["fetch", "rev-parse", "ls-tree", "grep"]) await t.test(operation, async t => {
    const w = await world(t);
    w.refuse(() => {
      w.merge({ "world.txt": "main moved before the failed read\n" });
      w.fail(args => args[0] === operation && (operation === "fetch" || w.reads >= 2));
    });
    const result = await w.land([input()]);
    assert.equal(result.refused.length, 1);
    assert.equal(result.refused[0]?.reserved_id, ID);
    assert.equal(result.refused[0]?.id_release, operation === "grep" ? "kept_main_holds_path" : "unreadable");
    assert.match(String(result.refused[0]?.id_release_detail), /could not be read/);
    assert.equal(w.ref(), w.anchor);
    assert.equal(w.rows.some(r => r.step === "task_id.reservation_released"), false);
  });
});

test("W1-T17989 criterion 3: invariant:unlanded-id-still-released — a refused new file that the newest main does not hold still releases its id", async t => {
  for (const advances of [false, true]) await t.test(advances ? "main advances" : "main is unchanged", async t => {
    const w = await world(t);
    w.refuse(advances ? () => w.merge({ "world.txt": "main moved without the refused task\n" }) : undefined);
    const result = await w.land([input()]);
    assert.equal(result.refused[0]?.id_release, "released");
    assert.equal(w.ref(), "");
    assert.deepEqual(w.rows.filter(r => r.step === "task_id.reservation_released").map(r => r.reserved_id), [ID]);
    assert.equal(w.reads, 2, "release resolves main again even when it has not advanced");
    // W1-T17987: before the deletion, the release itself asks whether any live branch files the id. That is one object-only
    // fetch, which moves no origin/main, and one search over the listed heads,
    // whose "no match" a listing then proves (W1-T20373). All are counted apart from the landing's.
    const [ofRelease, ofLanding] = [true, false].map(own => w.calls.filter(args => args[0] === "fetch" && args.includes("--refmap=") === own));
    assert.equal(ofLanding?.length, 2);
    assert.equal(ofRelease?.length, 1);
    const [byRelease, byLanding] = [true, false].map(own => w.calls.filter(args => args[0] === "grep" && args.includes("--full-name") === own));
    assert.deepEqual(byRelease?.map(args => args[1] === "-L"), [false, true]);
    const searches = byLanding?.map(args => args[4]);
    assert.deepEqual(searches, advances ? [w.firstMain, w.newestMain] : [w.firstMain]);
  });
});

test("W1-T17989 criterion 4: invariant:landing-keeps-one-main — the landing's tree and preflight still use the main it resolved first", async t => {
  const w = await world(t);
  w.refuse(() => w.merge({ [OTHER_PATH]: record(ID), "world.txt": "a newer main\n" }));
  const sibling = input("W1-T97990", "plan/tasks.d/W1-T97990-fixture.yaml");
  const result = await w.land([input(), sibling]);
  assert.equal(result.refused[0]?.id_release, "kept_main_holds_path");
  assert.deepEqual(result.landed, [sibling.relPath]);
  assert.equal(result.pushed, true);
  assert.notEqual(w.newestMain, w.firstMain);
  const trees = w.calls.filter(args => args[0] === "read-tree");
  assert.ok(trees.length > 1);
  assert.ok(trees.every(args => args[1] === w.firstMain));
  assert.ok(w.preflights.includes(w.firstMain), "main's own preflight uses the pinned main");
  for (const sha of w.preflights.filter(sha => sha !== w.firstMain)) {
    assert.equal(w.parent(sha), w.firstMain);
    assert.equal(w.blob(sha, "world.txt"), w.blob(w.firstMain, "world.txt"));
  }
  assert.equal(w.rows.some(r => r.step === "task_id.reservation_released"), false);
});

test("W1-T17987: a landing that sets a file aside keeps the id another waiting file names, and frees it when none does", async t => {
  for (const shared of [true, false]) await t.test(shared ? "another file waits" : "no other file waits", async t => {
    const w = await world(t);
    // The second file waits under another path; the refusal below is of the first alone.
    const sibling = input(shared ? ID : "W1-T97990", "plan/tasks.d/W1-T97990-fixture.yaml");
    assert.equal((await w.land([input(), sibling], true)).waiting.length, 2);
    w.merge({ "world.txt": "main moves after staging\n" });
    w.refuse();
    const result = await w.land([]);
    assert.deepEqual(result.setAside.map(r => r.path), [PATH]);
    const row = w.rows.find(r => r.step === "task_files_landing.set_aside");
    assert.equal(row?.id_release, shared ? "kept_filed" : "released");
    assert.equal(w.ref(), shared ? w.anchor : "");
    if (shared) assert.match(String(w.rows.find(r => r.step === "task_id.reservation_release_skipped")?.detail), /waits for the landing/);
  });
});

test("W1-T17987: a landing into the public repository keeps an id that a live branch of the plan destination files", async t => {
  for (const filed of ["on a branch", "nowhere", "unreadable"]) await t.test(filed, async t => {
    const root = mkdtempSync(join(tmpdir(), "rmd-landing-public-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "state"));
    writeFileSync(planDestinationPath(join(root, "state")), JSON.stringify({ repository: `${TARGET.owner}/${TARGET.repo}`, kinds: ["task"] }));
    const seed = { "plan/tasks.yaml": "[]\n" };
    const destination = originWithClone(join(root, "repos", TARGET.repo), { scope: t, seed });
    const publicRepo = originWithClone(join(root, "public"), { scope: t, seed: { ...seed, "fixture-id.txt": `${root}\n` } });
    const publicTarget = { owner: "acme", repo: "remudero" };
    const anchor = publicRepo.origin.git("commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-m",
      formatReservationAnchorMessage({ branch: landingIdentity({ family: "task-files", targetRepository: publicTarget, sourceRepository: publicTarget }).branch, startedAt: "2026-12-22T00:00:00Z" }));
    publicRepo.origin.git("update-ref", taskIdReservationRef(ID), anchor);
    if (filed === "on a branch") {
      mkdirSync(join(destination.clone.dir, "plan/tasks.d"));
      writeFileSync(join(destination.clone.dir, PATH), record(ID));
      destination.clone.git("add", "plan");
      destination.clone.git("-c", `user.name=${GIT_REPO_FIXTURE_IDENTITY.name}`, "-c", `user.email=${GIT_REPO_FIXTURE_IDENTITY.email}`, "commit", "-qm", "file it");
      destination.clone.git("push", "-q", "origin", "HEAD:refs/heads/open-pull-request");
    }
    if (filed === "unreadable") destination.clone.git("remote", "set-url", "origin", join(root, "gone.git"));
    const result = await withLiveWritesAllowed(() => landTaskFilesAsync(publicRepo.clone.dir, [input()], {
      stateRoot: root, targetRepository: publicTarget, sourceRepository: publicTarget, log: () => {},
      gitAsync: async (args, opts) => execFileSync("git", ["-C", publicRepo.clone.dir, ...args], { encoding: "utf8", env: opts?.env ?? process.env, stdio: "pipe" }),
      gh: () => "[]", planPrPreflight: async () => RED,
    }));
    const expected = { "on a branch": "kept_filed", nowhere: "released", unreadable: "unreadable" }[filed];
    assert.equal(result.refused[0]?.id_release, expected, JSON.stringify(result));
    assert.equal(publicRepo.origin.git("for-each-ref", "--format=%(objectname)", taskIdReservationRef(ID)), expected === "released" ? "" : anchor);
  });
});

test("W1-T17987: a landing pull request closed unmerged gives its id back only once its branch no longer names it", async t => {
  const PR = "https://github.com/acme/remudero-ops/pull/1";
  const cases = {
    "the branch is the closed pull request's head": "released",
    "a pull request opened again": "kept_filed",
    "the listing fails": "kept_filed",
    "the push fails": "kept_filed",
    "a newer landing was pushed before the check": "kept_filed",
    "a newer landing is pushed after the check": "kept_filed",
    "the branch never had a pull request": "kept_filed",
    "its pull request merged": "kept_filed",
  };
  for (const [name, expected] of Object.entries(cases)) await t.test(name, async t => {
    const w = await world(t);
    const opened = await w.land([input()]);
    assert.deepEqual(opened.landed, [PATH], JSON.stringify(opened));
    const head = w.landingTip();
    assert.match(w.blob(head, PATH), new RegExp(ID), "positive control: the closed pull request's branch names the id");
    let openListings = 0;
    w.github(args => {
      if (args[1] === "view") return JSON.stringify({ state: "CLOSED" });
      if (args[1] !== "list") return "[]";
      if (args[args.indexOf("--state") + 1] === "closed") {
        if (name === "a newer landing is pushed after the check") w.pushLanding();
        if (name === "the branch never had a pull request") return "[]";
        return JSON.stringify([{ url: PR, headRefOid: head, state: name === "its pull request merged" ? "MERGED" : "CLOSED" }]);
      }
      if (++openListings === 1) return "[]";
      if (name === "the listing fails") throw new Error("fixture: the listing does not answer");
      return name === "a pull request opened again" ? JSON.stringify([{ url: "https://github.com/acme/remudero-ops/pull/2" }]) : "[]";
    });
    if (name === "the push fails") w.fail(args => args[0] === "push");
    if (name === "a newer landing was pushed before the check") w.pushLanding();
    const later = await w.land([]);
    assert.deepEqual(later.setAside.map(r => r.path), [PATH]);
    const row = w.rows.find(r => r.step === "task_files_landing.set_aside");
    assert.equal(row?.id_release, expected, JSON.stringify(w.rows));
    assert.equal(w.ref(), expected === "released" ? "" : w.anchor);
    const steps = w.rows.map(r => r.step);
    if (expected === "released") {
      assert.equal(w.landingTip(), w.originMain());
      assert.equal(w.rows.find(r => r.step === "task_files_landing.branch_emptied")?.head_sha, head);
      assert.ok(steps.indexOf("task_files_landing.branch_emptied") < steps.indexOf("task_id.reservation_releasing"));
    } else {
      assert.equal(w.landingTip(), name.startsWith("a newer landing") ? w.newerLanding : head, "the branch keeps its commits");
      assert.notEqual(w.landingTip(), w.originMain());
      assert.equal(steps.includes("task_files_landing.branch_not_emptied"), name !== "a pull request opened again");
    }
  });
});

test("W1-T17987: a landing whose release cannot be read or recorded keeps the id and still answers", async t => {
  for (const cause of ["unread", "unrecorded"]) await t.test(cause, async t => {
    const w = await world(t);
    const opened = await w.land([input()]);
    assert.deepEqual(opened.landed, [PATH]);
    w.github(args => args[1] === "view" ? JSON.stringify({ state: "CLOSED" }) : "[]");
    if (cause === "unread") w.fail(args => args[0] === "grep" || args[0] === "ls-tree");
    else {
      // The branch still names the id, so the release keeps it, and the row that says so cannot be written.
      w.fail(args => args[0] === "push");
      w.deaf("task_id.reservation_release_skipped");
    }
    const later = await w.land([]);
    assert.deepEqual(later.setAside.map(r => r.path), [PATH]);
    assert.equal(w.ref(), w.anchor);
    const row = w.rows.find(r => r.step === "task_files_landing.set_aside");
    assert.equal(row?.id_release, cause === "unread" ? "kept_main_holds_path" : "failed");
  });
});
