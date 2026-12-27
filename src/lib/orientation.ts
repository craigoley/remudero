/**
 * The deterministic, harness-owned docs/ORIENTATION.md regeneration STEP
 * (W1-T39). Extracted from `retroCommand` (src/run-task.ts) into its own
 * module so the mechanism itself — write, `git add`, commit-if-changed —
 * is independently exercisable against a REAL git worktree, not merely
 * described. Standing rule 13: "A doc that DESCRIBES a mechanism is never
 * proof the mechanism EXISTS." test/orientation.test.ts drives this against
 * a real temp git repo across two simulated retro passes and asserts the
 * actual `git show` diff of the second commit names the REFRESHED
 * state/next-task — the falsifier this module exists to make possible.
 */

import { hostWorktreeGit } from "./worktree-git.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractStandingRules, renderOrientation, type RetroGather } from "./retro.js";
import type { Task } from "./plan.js";

export interface RegenerateOrientationOpts {
  /** The git worktree to write docs/ORIENTATION.md into and commit within. */
  worktreePath: string;
  /** ISO timestamp (or any caller-supplied label) stamped into the doc. */
  generatedAt: string;
  /** The same deterministic gather the retro's plan-sync PR is built from. */
  gather: RetroGather;
  /** The next runnable task (see {@link import("./drain.js").nextRunnable}), if any. */
  nextTask?: Task;
}

export interface RegenerateOrientationResult {
  /** Repo-relative path written (always `docs/ORIENTATION.md`). */
  relPath: string;
  /** The rendered content (whether or not it differed from what was on disk). */
  content: string;
  /** True iff content differed from HEAD and a new commit was made. */
  committed: boolean;
  /** `git show` of the new commit (patch + stat) — OMITTED when `committed` is false
   *  (nothing changed, so there is no new commit to show). Real, observable proof of
   *  the regeneration, not a description of it. */
  diff?: string;
}

const REL_PATH = "docs/ORIENTATION.md";
const NEXT_TASK_HEADING = "## Next runnable task";

function readExistingPage(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

/** The page's `## … recovered record` sections, verbatim: hand-recovered text no regeneration input can rebuild. */
function recoveredRecordSections(page: string): string[] {
  const sections: string[][] = [];
  let current: string[] | undefined;
  let fence: string | undefined;
  for (const rawLine of page.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = rawLine.replace(/\r?\n$/, "");
    // A generated heading ends a section even inside an unclosed fence, so a record never swallows the page.
    const generated = line === NEXT_TASK_HEADING || line.startsWith("## Never-do invariants");
    if (generated || (!fence && /^##? /.test(line))) {
      fence = undefined;
      current = /^## .*\brecovered record\b/i.test(line) ? [] : undefined;
      if (current) sections.push(current);
    }
    current?.push(rawLine);
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence) fence = mark;
    else if (mark?.startsWith(fence) && line.trim() === mark) fence = undefined;
  }
  return sections.map((lines) => lines.join(""));
}

/**
 * Render docs/ORIENTATION.md from `opts.gather`/`opts.nextTask` + the
 * worktree's own MASTER-PLAN.md §12 Standing rules, carry over the existing page's
 * recovered-record sections ahead of the next task, write it, and — ONLY if
 * the content changed from what's currently committed — stage + commit it
 * as its own labeled commit ("chore(plan): regenerate docs/ORIENTATION.md").
 * Never relies on a caller to remember to `git add` it. Idempotent: calling
 * this twice with an UNCHANGED gather/nextTask produces `committed: false`
 * the second time (no spurious commit).
 */
export function regenerateOrientation(opts: RegenerateOrientationOpts): RegenerateOrientationResult {
  const { worktreePath, generatedAt, gather, nextTask } = opts;
  const standingRules = extractStandingRules(readFileSync(join(worktreePath, "MASTER-PLAN.md"), "utf8"));
  const pagePath = join(worktreePath, REL_PATH);
  const previous = readExistingPage(pagePath);
  const recovered = recoveredRecordSections(previous).map((section) => {
    // Add a separator only where missing; existing line endings and blank lines belong to the record.
    if (section.endsWith("\n\n") || section.endsWith("\r\n\r\n")) return section;
    return section + (section.endsWith("\n") ? "\n" : "\n\n");
  }).join("");
  // A function replacer: record text holding `$&` must not be read as a replacement pattern.
  const content = renderOrientation({ generatedAt, gather, nextTask, standingRules }).replace(
    `\n${NEXT_TASK_HEADING}\n`,
    () => `\n${recovered}${NEXT_TASK_HEADING}\n`,
  );

  mkdirSync(join(worktreePath, "docs"), { recursive: true });
  writeFileSync(pagePath, content);
  hostWorktreeGit(worktreePath, ["add", REL_PATH]);

  try {
    hostWorktreeGit(worktreePath, ["diff", "--cached", "--quiet"]);
    // exit 0 ⇒ nothing staged ⇒ content is unchanged from HEAD; nothing to commit.
    return { relPath: REL_PATH, content, committed: false };
  } catch {
    // non-zero ⇒ staged changes exist ⇒ commit them as their own, clearly-labeled commit.
    // W1-T136: "rmd" is NOT a valid commitlint type (see commitlint.config.mjs /
    // CONVENTIONAL_LIMITS in lib/commit-message.ts) — the old literal
    // "rmd retro: regenerate docs/ORIENTATION.md" shipped a red REQUIRED check on every
    // retro that touched ORIENTATION.md, since commitlint lints the whole
    // origin/main..HEAD range, not just this one commit. `chore(plan): ...` matches this
    // repo's existing plan-machinery commit convention and is proven commitlint-clean.
    hostWorktreeGit(worktreePath, ["commit", "-m", "chore(plan): regenerate docs/ORIENTATION.md"]);
    const diff = hostWorktreeGit(worktreePath, ["show", "--stat=200", "-p", "HEAD"], { maxBuffer: 1 << 24 });
    return { relPath: REL_PATH, content, committed: true, diff };
  }
}
