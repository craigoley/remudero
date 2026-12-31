// W1-T15995: an ops-catalog task's review text stays private (W1-T12207). W1-T15491's follow-up filer queues each
// review's follow-up clauses as plan feedback, and queued feedback lands in the PUBLIC checkout unless the host's plan
// destination is named and takes the feedback kind; an entry already in the public checkout stays there. So an ops
// task's follow-ups file only where they stay private, and otherwise one row says they were withheld.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fileFollowUpsAfterPost, opsFollowUpsWithheldReason, REVIEW_FOLLOW_UP_FILED_STEP, REVIEW_FOLLOW_UP_FILING_FAILED_STEP } from "#src/cli/commands/review.js";
import { feedbackEntryPath, feedbackEntryRepoPath, stageFeedbackCaptureAsync } from "#src/lib/feedback.js";
import { fixedClock } from "#src/lib/clock.js";
import { feedbackLandingSweepRungs, LANDING_BRANCH, landFeedbackStatusContent, queuedFeedbackLandings, readQueuedFeedbackRecords } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { fileReviewFollowUps, liveReviewFollowUpFilingPorts, reviewFollowUpEntryId, type ReviewFollowUpFilingInput } from "#src/lib/review-follow-up-filing.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HEAD = "b".repeat(40);
const ID = reviewFollowUpEntryId("acme", "remudero", 41, 2);

function input(): Omit<ReviewFollowUpFilingInput, "prNumber"> & { prNumber: number } {
  return { owner: "acme", repo: "remudero", prNumber: 41, headSha: HEAD, provider: "openai", model: "m",
    followUps: [{ criterion: 2, clause: "an empty list is not handled", source: "fail-b" }] };
}

/** Runs git in `cwd` with a fixture identity, since CI has none. */
function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "ignore" });
}

/** A checkout whose origin/main holds `files` at one commit; `dropFromTree` then deletes them from the working tree. */
function checkout(dir: string, files: Record<string, string>, dropFromTree = false): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "fixture");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  if (dropFromTree) for (const rel of Object.keys(files)) rmSync(join(dir, rel));
}

type PublicEntry = "none" | "on-disk" | "origin-main-only";

/** A host: its state dir with `destination` as plan-destination.json (undefined for none), the destination's ops
 *  checkout beside it (unless `opsCheckout` is false), and a public checkout holding the PR's entry as `publicEntry`. */
function host(t: Parameters<typeof ownedFixtureDir>[0], destination: string | undefined, publicEntry: PublicEntry = "none", opsCheckout = true) {
  const { dir } = ownedFixtureDir(t, "ops-follow-up-destination");
  const stateDir = join(dir, "state"), publicRoot = join(dir, "public");
  mkdirSync(stateDir, { recursive: true });
  if (destination !== undefined) writeFileSync(planDestinationPath(stateDir), destination);
  if (opsCheckout) checkout(join(dir, "repos", "ops"), {});
  const entry = { [feedbackEntryRepoPath(ID)]: "status: new\nraw: earlier\n" };
  checkout(publicRoot, publicEntry === "none" ? {} : entry, publicEntry === "origin-main-only");
  if (publicEntry === "origin-main-only") assert.equal(existsSync(feedbackEntryPath(publicRoot, ID)), false, "the working tree lacks it");
  return (ids: readonly string[]) => opsFollowUpsWithheldReason(stateDir, publicRoot, ids);
}

function recorder() {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const filed: unknown[] = [];
  return { rows, filed, log: (step: string, extra: Record<string, unknown> = {}) => { rows.push([step, extra]); },
    filer: async (i: ReviewFollowUpFilingInput) => { filed.push(i); return { filed: [ID], updated: [], unchanged: [], triaged: [] }; } };
}

const PRIVATE = JSON.stringify({ repository: "acme/ops", kinds: ["feedback", "task"] });

test("W1-T15995 criterion 1: an ops-catalog task's follow-ups are withheld unless the plan destination is named, takes feedback and holds no public entry", async (t) => {
  for (const [label, destination, publicEntry, reason] of [
    ["no destination file", undefined, "none", /withheld: the plan destination is off, so queued feedback lands in the public repository/],
    ["an unreadable destination", "{not json", "none", /withheld: the plan destination could not be determined/],
    ["a named destination with no checkout", PRIVATE, "none", /withheld: the plan destination could not be determined/],
    ["a destination without the feedback kind", JSON.stringify({ repository: "acme/ops", kinds: ["task"] }), "none", /does not take the feedback kind/],
    ["an entry in the public checkout", PRIVATE, "on-disk", /already held by the public repository/],
    ["an entry only public origin/main holds, the checkout lagging", PRIVATE, "origin-main-only", /already held by the public repository/],
  ] as const) {
    await t.test(label, async (st) => {
      const r = recorder();
      const check = host(st, destination, publicEntry, label !== "a named destination with no checkout");
      await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops", opsWithheld: check }, r.log);
      assert.equal(r.filed.length, 0, "nothing is filed");
      assert.equal(r.rows.length, 1);
      const [step, extra] = r.rows[0]!;
      assert.equal(step, REVIEW_FOLLOW_UP_FILING_FAILED_STEP);
      assert.equal(extra.withheld, true);
      assert.match(String(extra.reason), reason);
      assert.match(String(extra.reason), /stay in their private review\.follow_up_finding rows$/);
      assert.equal(JSON.stringify(extra).includes("acme/ops"), false, "the row never names the private destination");
    });
  }

  await t.test("an ops task given no destination check files nothing", async () => {
    const r = recorder();
    await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops" }, r.log);
    assert.deepEqual([r.filed.length, r.rows[0]![0], r.rows[0]![1].withheld], [0, REVIEW_FOLLOW_UP_FILING_FAILED_STEP, true]);
  });

  await t.test("a destination check that throws withholds and is one row, never a throw", async () => {
    const r = recorder();
    await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops", opsWithheld: async () => { throw new Error("no HEAD"); } }, r.log);
    assert.equal(r.filed.length, 0);
    assert.match(String(r.rows[0]![1].reason), /^withheld: the plan destination check failed \(no HEAD\)/);
  });

  await t.test("the check reads one entry id per criterion", async (st) => {
    const r = recorder();
    const seen: string[][] = [];
    const check = host(st, PRIVATE);
    await fileFollowUpsAfterPost(r.filer, { ...input(), followUps: [...input().followUps, { criterion: 2, clause: "x", source: "follow-up-line" },
      { criterion: 3, clause: "y", source: "follow-up-line" }], catalog: "ops", opsWithheld: (ids) => { seen.push([...ids]); return check(ids); } }, r.log);
    assert.deepEqual(seen, [[ID, reviewFollowUpEntryId("acme", "remudero", 41, 3)]]);
  });
});

test("W1-T15995 criterion 2: any other catalog files as before whatever the destination, and an ops task with a private destination files too", async (t) => {
  for (const catalog of ["public", undefined] as const) {
    await t.test(`catalog ${String(catalog)} with no destination files and never consults the check`, async (st) => {
      const r = recorder();
      let consulted = 0;
      const check = host(st, undefined);
      await fileFollowUpsAfterPost(r.filer, { ...input(), catalog, opsWithheld: (ids) => { consulted++; return check(ids); } }, r.log);
      assert.equal(consulted, 0);
      assert.equal(r.filed.length, 1);
      assert.deepEqual(r.rows.map(([s]) => s), [REVIEW_FOLLOW_UP_FILED_STEP]);
    });
  }

  await t.test("an ops task with a named destination taking feedback files, and the filer receives the checked repository", async (st) => {
    const r = recorder();
    await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops", opsWithheld: host(st, PRIVATE) }, r.log);
    assert.deepEqual(r.filed, [{ ...input(), privateRepository: "acme/ops" }]);
    assert.deepEqual(r.rows.map(([s]) => s), [REVIEW_FOLLOW_UP_FILED_STEP]);
  });
});


function queueHost(t: Parameters<typeof ownedFixtureDir>[0]) {
  const { dir: stateRoot } = ownedFixtureDir(t, "ops-follow-up-queue");
  const stateDir = join(stateRoot, "state");
  const publicRoot = join(stateRoot, "public");
  const opsRoot = join(stateRoot, "repos", "ops");
  const otherRoot = join(stateRoot, "repos", "other");
  mkdirSync(stateDir);
  mkdirSync(join(stateRoot, "repos"));
  const pub = originWithClone(publicRoot, { scope: t });
  const ops = originWithClone(opsRoot, { scope: t });
  const other = originWithClone(otherRoot, { scope: t });
  // Keep GitHub identities on the remotes, but route both SSH git verbs to the owned bare fixtures.
  const ssh = join(stateRoot, "fixture-ssh");
  writeFileSync(ssh, `#!/bin/sh
for arg do verb="$arg"; done
case "$verb" in
  "git-upload-pack 'acme/ops.git'") exec git-upload-pack "${ops.origin.dir}" ;;
  "git-receive-pack 'acme/ops.git'") exec git-receive-pack "${ops.origin.dir}" ;;
  "git-upload-pack 'acme/other.git'") exec git-upload-pack "${other.origin.dir}" ;;
  "git-receive-pack 'acme/other.git'") exec git-receive-pack "${other.origin.dir}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  for (const [repo, name] of [[ops, "ops"], [other, "other"]] as const) {
    repo.clone.git("remote", "set-url", "origin", `git@github.com:acme/${name}.git`);
    repo.clone.git("config", "core.sshCommand", ssh);
    // This clone's SSH command can only open the fixture's bare repositories.
    repo.clone.git("config", "remote.origin.pushurl", `git@github.com:acme/${name}.git`);
  }
  const configure = (destination?: string) => {
    if (destination === undefined) rmSync(planDestinationPath(stateDir), { force: true });
    else writeFileSync(planDestinationPath(stateDir), destination);
  };
  configure(PRIVATE);
  const r = recorder();
  const file = async (clause = input().followUps[0]!.clause, catalog: "ops" | "public" = "ops") => {
    await fileFollowUpsAfterPost(
      (i) => fileReviewFollowUps(i, liveReviewFollowUpFilingPorts(publicRoot, stateRoot)),
      { ...input(), followUps: [{ criterion: 2, clause, source: "fail-b" }], catalog,
        opsWithheld: (ids) => opsFollowUpsWithheldReason(stateDir, publicRoot, ids) }, r.log,
    );
    assert.equal(r.rows.at(-1)?.[0], REVIEW_FOLLOW_UP_FILED_STEP);
  };
  const target = { owner: "acme", repo: "remudero" };
  let visibility = "true";
  const sweep = (mode: "configured" | "unscoped" | "destination-only" = "configured") => {
    const opts = {
      stateRoot, clock: fixedClock(Date.now() + 24 * 60 * 60_000), log: r.log,
      ...(mode === "unscoped" ? {} : { planDestinationStateDir: stateDir }),
      ...(mode === "destination-only" ? { destinationOnlyFor: [{ owner: "acme", repo: "other-target" }, target] as const } : {}),
      targetRepository: target, sourceRepository: target,
      planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }),
      gh: (args: string[]) => {
        if (args[0] === "api" && args[1] === "repos/acme/ops") return visibility;
        if (args[0] === "pr" && args[1] === "list") return "[]";
        if (args[0] === "pr" && args[1] === "create") return "https://github.com/acme/remudero/pull/77";
        throw new Error(`unexpected GitHub call: ${args.join(" ")}`);
      },
    };
    return withLiveWritesAllowed(() => feedbackLandingSweepRungs(publicRoot, opts).atBoot());
  };
  const rel = feedbackEntryRepoPath(ID);
  const pending = () => queuedFeedbackLandings(stateRoot);
  const record = () => readQueuedFeedbackRecords(stateRoot).get(rel);
  const published = (repo: typeof pub, path = rel) => {
    assert.equal(repo.origin.git("branch", "--list", LANDING_BRANCH), LANDING_BRANCH, JSON.stringify(r.rows.slice(-4)));
    return repo.origin.git("show", `${LANDING_BRANCH}:${path}`);
  };
  const untouched = (repo: typeof pub) => assert.equal(repo.origin.git("branch", "--list", LANDING_BRANCH), "");
  return { stateRoot, publicRoot, configure, file, sweep, pending, record, published, untouched, pub, ops, other,
    rows: r.rows, rel, visibility: (value: string) => { visibility = value; } };
}

test("W1-T20175 queued ops follow-ups wait for their bound private repository", async (t) => {
  const h = queueHost(t);
  await h.file();
  assert.equal(existsSync(feedbackEntryPath(h.publicRoot, ID)), false);
  for (const [destination, mode] of [
    [JSON.stringify({ repository: "acme/ops", kinds: ["task"] }), "destination-only"],
    [JSON.stringify({ repository: "acme/ops", kinds: ["task"] }), "configured"],
    [undefined, "configured"],
    [JSON.stringify({ repository: "acme/other", kinds: ["feedback"] }), "configured"],
    [PRIVATE, "unscoped"],
  ] as const) {
    h.configure(destination);
    const before = h.rows.length;
    await h.sweep(mode);
    assert.deepEqual(h.pending(), [h.rel]);
    for (const repo of [h.pub, h.ops, h.other]) h.untouched(repo);
    assert.ok(h.rows.slice(before).some(([, extra]) => JSON.stringify(extra.refused)?.includes("bound private feedback destination")));
  }
  h.visibility("false");
  await h.sweep("destination-only");
  assert.deepEqual(h.pending(), [h.rel]);
  h.untouched(h.ops);
  h.visibility("true");
  h.ops.clone.git("config", "remote.origin.pushurl", "git@github.com:acme/other.git");
  await h.sweep("destination-only");
  assert.deepEqual(h.pending(), [h.rel]);
  h.untouched(h.other);
  h.ops.clone.git("config", "remote.origin.pushurl", "git@github.com:acme/ops.git");
  await h.sweep("destination-only");
  assert.match(h.published(h.ops), /an empty list is not handled/);
  // Simulate the PR merging. Only the private pass acknowledges the now-landed entry.
  h.ops.origin.git("update-ref", "refs/heads/main", LANDING_BRANCH);
  await h.sweep("unscoped");
  assert.deepEqual(h.pending(), [h.rel]);
  await h.sweep("destination-only");
  assert.deepEqual(h.pending(), []);
});

test("W1-T20175 rewriting a queued ops follow-up preserves its private binding", async (t) => {
  const h = queueHost(t);
  await h.file();
  h.configure(JSON.stringify({ repository: "acme/other", kinds: ["feedback"] }));
  await h.file("a second synthetic clause");
  assert.equal(h.record()?.review_follow_up_repository, "acme/ops");
  await h.sweep("destination-only");
  assert.deepEqual(h.pending(), [h.rel]);
  h.untouched(h.other);
  h.configure(PRIVATE);
  await h.sweep();
  const landed = h.published(h.ops);
  assert.match(landed, /an empty list is not handled/);
  assert.match(landed, /a second synthetic clause/);
});

test("W1-T20175 the live filer rejects an ops clause for a queued public follow-up", async (t) => {
  const h = queueHost(t);
  await h.file(undefined, "public");
  const publicEntry = h.record();
  assert.equal(publicEntry?.review_follow_up_repository, null);

  await assert.rejects(
    fileReviewFollowUps({
      ...input(),
      privateRepository: "acme/ops",
      followUps: [{ criterion: 2, clause: "a private synthetic clause", source: "fail-b" }],
    }, liveReviewFollowUpFilingPorts(h.publicRoot, h.stateRoot)),
    { message: "an ops clause cannot be added to a public review follow-up" },
  );
  assert.deepEqual(h.record(), publicEntry);
});

test("W1-T20175 ordinary feedback and public follow-ups keep their routing", async (t) => {
  const h = queueHost(t);
  h.configure();
  await h.file(undefined, "public");
  const { entry } = await stageFeedbackCaptureAsync(h.publicRoot, h.stateRoot, { raw: "ordinary feedback", origin: "cli" });
  const unknown = feedbackEntryRepoPath(reviewFollowUpEntryId("acme", "remudero", 42, 2));
  assert.deepEqual(landFeedbackStatusContent(h.publicRoot, unknown, "status: new\nraw: catalog unknown\n", { stateRoot: h.stateRoot }).queued, [unknown]);
  await h.sweep();
  assert.match(h.published(h.pub, feedbackEntryRepoPath(entry.id)), /ordinary feedback/);
  assert.match(h.published(h.pub), /an empty list is not handled/);
  assert.equal(h.pub.origin.git("ls-tree", LANDING_BRANCH, "--", unknown), "");
  assert.ok(h.pending().includes(unknown));
  h.untouched(h.ops);
});

test("W1-T20175 a queued note with no binding lands only as a new status for the note main holds", async (t) => {
  const h = queueHost(t);
  const closed = h.rel;
  const edited = feedbackEntryRepoPath(reviewFollowUpEntryId("acme", "remudero", 42, 2));
  const note = (id: string, raw: string, status: string) => `id: ${id}\nraw: ${raw}\nstatus: ${status}\n`;
  const ops = h.ops.clone;
  mkdirSync(join(ops.dir, "plan", "feedback"), { recursive: true });
  for (const rel of [closed, edited]) writeFileSync(join(ops.dir, rel), note(rel, "the first text", "new"));
  ops.git("add", "-A");
  ops.git("commit", "--quiet", "-m", "chore: seed notes");
  ops.git("push", "--quiet", "origin", "HEAD:main");
  const queue = (rel: string, text: string) => landFeedbackStatusContent(ops.dir, rel, text, { stateRoot: h.stateRoot });
  queue(closed, `${note(closed, "the first text", "rejected")}settled_reason: fixed on main\n`);
  queue(edited, note(edited, "a synthetic private text", "rejected"));

  await h.sweep("unscoped");
  h.untouched(h.pub);
  assert.deepEqual(h.pending().sort(), [closed, edited].sort(), "the public repository holds neither note");

  await h.sweep();
  assert.match(h.published(h.ops, closed), /status: rejected\nsettled_reason: fixed on main/);
  assert.match(h.published(h.ops, edited), /the first text\nstatus: new/, "new text is not proven by the note's name");
  assert.ok(h.pending().includes(edited));

  h.ops.origin.git("update-ref", "refs/heads/main", LANDING_BRANCH);
  await h.sweep();
  assert.deepEqual(h.pending(), [edited], "the landed closure leaves the queue");
});
