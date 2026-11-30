#!/usr/bin/env node
// W1-T15440: run reviews on a host without the GitHub App key (the Mac agent account) and post them where it lives.
//   node --import tsx scripts/remote-review-runner.mts --repo craigoley/remudero [--interval-s 60] [--once]
// The checkout it runs from is the reviewer code: when nothing is in flight it is brought to origin/main.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { appendLedger } from "#src/lib/ledger.js";
import {
  AZURE_POST_TARGET, initialRemoteReviewRunnerState, listReviewCandidates, readMacCapacity, remoteReviewTick, reviewOnce, runCommand,
} from "#src/lib/remote-review-runner.js";

const { values } = parseArgs({ options: {
  repo: { type: "string", multiple: true }, "interval-s": { type: "string", default: "60" }, once: { type: "boolean", default: false },
  "token-file": { type: "string", default: join(homedir(), ".config/remudero/claude-oauth-token") },
} });
const repos = (values.repo ?? ["craigoley/remudero"]).map((full) => { const [owner, repo] = full.split("/"); return { owner: owner!, repo: repo! }; });
const checkout = process.cwd();
const stateDir = join(homedir(), "Remudero", "state");
const localSpoolDir = join(homedir(), "Remudero", "review-spool");
mkdirSync(stateDir, { recursive: true });
mkdirSync(localSpoolDir, { recursive: true });
const ledger = join(stateDir, "remote-review.ndjson");
const log = (step: string, extra: Record<string, unknown> = {}): void => { appendLedger(ledger, { step, lane: "remote-review", host_pid: process.pid, ...extra }); };
const state = initialRemoteReviewRunnerState();

const tick = () => remoteReviewTick(state, {
  readCapacity: () => readMacCapacity(checkout),
  listCandidates: async (skip) => (await Promise.all(repos.map((at) => listReviewCandidates(at, skip)))).flat()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  review: (candidate) => reviewOnce({ candidate, rmd: ["./bin/rmd"], cwd: checkout, localSpoolDir, target: AZURE_POST_TARGET, env: process.env,
    claudeTokenFile: values["token-file"] }),
  refreshReviewerCode: async () => {
    const before = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    await runCommand("git", ["fetch", "-q", "origin", "main"], { cwd: checkout });
    const main = (await runCommand("git", ["rev-parse", "origin/main"], { cwd: checkout })).stdout.trim();
    if (main === "" || main === before) return;
    const lockChanged = (await runCommand("git", ["diff", "--quiet", before, main, "--", "package-lock.json"], { cwd: checkout })).code !== 0;
    await runCommand("git", ["checkout", "-q", "--detach", main], { cwd: checkout });
    if (lockChanged) await runCommand("npm", ["ci", "--no-audit", "--no-fund"], { cwd: checkout });
    log("remote_review.reviewer_code", { from: before, to: main, npm_ci: lockChanged });
  },
  log,
  nowMs: () => Date.now(),
});

if (values.once) {
  await Promise.all((await tick()).started);
} else {
  const intervalMs = Number(values["interval-s"]) * 1000;
  for (;;) {
    await tick().catch((error: unknown) => log("remote_review.tick_failed", { error: String((error as Error)?.message ?? error) }));
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
