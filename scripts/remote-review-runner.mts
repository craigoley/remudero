#!/usr/bin/env node
// W1-T15440: run reviews on a host without the GitHub App key (the Mac agent account) and post them where it lives.
//   node --import tsx scripts/remote-review-runner.mts --repo craigoley/remudero [--interval-s 60] [--once]
// The checkout it runs from is the reviewer code: when nothing is in flight it is brought to origin/main.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { appendLedger } from "#src/lib/ledger.js";
import { AZURE_POST_TARGET, initialRemoteReviewRunnerState, remoteReviewTick, runCommand } from "#src/lib/remote-review-runner.js";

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
// The ledger `rmd review` on this host reads: a PR a worker here pushed has its writer row in it.
const localLedger = ledgerPathFor(loadConfig());

const tick = () => remoteReviewTick(state, {
  repos, checkout, rmd: ["./bin/rmd"], localSpoolDir, target: AZURE_POST_TARGET, env: process.env,
  claudeTokenFile: values["token-file"], localLedger, run: runCommand, log, nowMs: () => Date.now(),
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
