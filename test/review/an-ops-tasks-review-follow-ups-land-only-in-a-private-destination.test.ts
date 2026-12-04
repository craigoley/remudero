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
import { feedbackEntryPath, feedbackEntryRepoPath } from "#src/lib/feedback.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { reviewFollowUpEntryId, type ReviewFollowUpFilingInput } from "#src/lib/review-follow-up-filing.js";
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

  await t.test("an ops task with a named destination taking feedback files, and the filer sees only the filing input", async (st) => {
    const r = recorder();
    await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops", opsWithheld: host(st, PRIVATE) }, r.log);
    assert.deepEqual(r.filed, [input()], "catalog and the check never reach the filer");
    assert.deepEqual(r.rows.map(([s]) => s), [REVIEW_FOLLOW_UP_FILED_STEP]);
  });
});
