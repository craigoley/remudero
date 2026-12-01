// W1-T15389 — shared fixtures for the head-write-waits-for-a-live-review suites: a private instance whose config names
// its own root (so the write leaves read `<root>/state/...`), and a live W1-T15111 review hold in this process.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { OVER_LIVE_REVIEW_ENV } from "#src/lib/branch-update.js";
import { holdReviewHead, liveReviewHeadHolders } from "#src/lib/review.js";

export const HOLD_OWNER = "craigoley";
export const HOLD_REPO = "remudero";
export const HOLD_PR = 4242;
export const HOLD_PR_URL = `https://github.com/${HOLD_OWNER}/${HOLD_REPO}/pull/${HOLD_PR}`;

/** An instance under a private HOME; the operator override is cleared for the test and restored after it. */
export function holdInstance(t: TestContext): { root: string; ledgerPath: string; rows: () => Record<string, unknown>[] } {
  const home = mkdtempSync(join(tmpdir(), "rmd-t15389-home-"));
  const root = join(home, "Remudero");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  const oldHome = process.env.HOME;
  const oldOverride = process.env[OVER_LIVE_REVIEW_ENV];
  process.env.HOME = home;
  delete process.env[OVER_LIVE_REVIEW_ENV];
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldOverride === undefined) delete process.env[OVER_LIVE_REVIEW_ENV]; else process.env[OVER_LIVE_REVIEW_ENV] = oldOverride;
    rmSync(home, { recursive: true, force: true });
  });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  return {
    root, ledgerPath,
    rows: () => existsSync(ledgerPath)
      ? readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
      : [],
  };
}

/** A review in THIS process holding `head`, with its W1-T15111 record written; the returned release ends it. */
export function liveReviewHold(t: TestContext, ledgerPath: string, head: string): () => void {
  const release = holdReviewHead({ prUrl: HOLD_PR_URL, headSha: head }, { ledgerPath, runId: `review-PR15389-${head.slice(0, 6)}` });
  assert.equal(liveReviewHeadHolders(ledgerPath, head).length, 1, "the hold record is written");
  let released = false;
  const end = () => { if (!released) { released = true; release(); } };
  t.after(end);
  return end;
}
