import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { readLedgerLines } from "#src/lib/status.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { reviewCommand } from "#test/helpers/run-task-test.js";

export const OWN = "acme/core";
export const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const AT = "2026-12-25T09:00:00Z";
export const OWN_REPO = { id: 3, full_name: OWN };
export const OTHER_REPO = { id: 4, full_name: "someone/core" };

/** One REST pull request row. `repo` left out of `over` means the repository's own. */
export const row = (over: { login?: string; type?: string; ref?: string; repo?: unknown; number?: number } = {}) => ({
  number: over.number ?? 42, html_url: `https://github.com/${OWN}/pull/${over.number ?? 42}`, state: "open", body: "", created_at: AT, updated_at: AT,
  auto_merge: null, draft: false, user: { id: 1, login: over.login ?? "someone", type: over.type ?? "User" },
  head: { ref: over.ref ?? "topic", sha: HEAD, repo: "repo" in over ? over.repo : OWN_REPO }, base: { ref: "main", repo: OWN_REPO },
});

export function home(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-left-to-person-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, claudeBin: "/bin/true" } as Config;
  const ledgerPath = ledgerPathFor(config);
  const left = () => (existsSync(ledgerPath) ? readLedgerLines(ledgerPath) : []).filter((line) => line.step === "pr.left_to_person");
  return { root, config, ledgerPath, left };
}

export const VIEW_DEPS = { requiredContexts: () => [], readCiGateRequired: () => [] };
export function listing(rows: unknown[]) {
  const reads: string[] = [];
  const fetch = (args: string[]): unknown => {
    reads.push(args[1]!);
    return args[1]!.includes("/pulls?") ? rows : args[1]!.includes("/check-runs") ? { check_runs: [] } : { statuses: [] };
  };
  return { reads, fetch };
}

/** Runs `rmd review 42` up to the point where it would check the head out, and names what it reached. */
export async function review(config: Config, view: unknown, prArg = "42") {
  const reached: string[] = [];
  const trap = new Error("checkout trap");
  const code = await reviewCommand(prArg, ["--repo", OWN], {
    loadConfig: () => config, resolveOwnerRepo: () => ({ owner: "acme", repo: "core" }), fetchView: () => view,
    contributorAdmission: async () => {}, reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
    postReviewPending: async () => { reached.push("status"); return { posted: true } as never; },
    fetchHead: () => { reached.push("fetch"); },
    materialize: () => { reached.push("checkout"); throw trap; },
  }).catch((error: unknown) => { if (error !== trap) throw error; return "checkout" as const; });
  return { code, reached };
}
