/**
 * W1-T17710 — a site import that changes only data the owner already approved is merged by the fleet after review.
 *
 * OBSERVED 2026-12-21: seven of the eight daily import PRs waited 5 hours to 4.6 days for the owner's own merge, so the
 * public page ran days behind its data. The owner ruled that day: consented data files publish once checks and review
 * pass, and a new kind of data or page text still waits for the owner.
 *
 * INVARIANT unapproved-data-waits-for-the-owner: one staged file outside the approved list holds the whole PR.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { armIfVerdictPermitsAsync, isOwnerMergeOnlyHead } from "#src/lib/arm-auto-merge.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { SITE_CONSENTED_DATA_BRANCH, SITE_CONSENTED_DATA_FILES, SITE_IMPORT_BRANCH, SITE_STAGE_SCRIPT, siteImportBranchFor,
  syncFieldNoteSiteImport } from "#src/lib/field-trials-site-import.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { deriveDisposition, type OpenPrView } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = "2026-12-22T06:00:00.000Z";
const NOTE = { releaseId: "fn-2026-12-20-2026-12-22-abc", asOf: "2026-12-22T05:00:00.000Z" } as ModelFieldNoteBody;
const SITE_SUMMARY = "## Daily field note candidate: fn-2026-12-20-2026-12-22-abc\n\n- Release: fn\n"
  + "- Review: this note claims no review of its own. The owner merge of this PR is the only publication gate.\n\n### Acceptance\n- kept\n";

async function importWriting(t: TestContext, files: readonly string[]) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "consented-site" });
  mkdirSync(join(repo.dir, "data"));
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, "data/model-field-note-history.json"), '{"releases":[]}\n');
  writeFileSync(join(repo.dir, SITE_STAGE_SCRIPT), `import { writeFileSync } from "node:fs";
if (process.argv[2] !== "--daily-stage") process.exit(2);
for (const file of ${JSON.stringify(files)}) writeFileSync(file, '{"new":true}\\n');
writeFileSync(process.argv[4], ${JSON.stringify(SITE_SUMMARY)});
console.log(JSON.stringify({ outcome: "staged" }));
`);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  const pulls: { head?: string; body?: string }[] = [];
  const refs: string[] = [];
  const commits: string[] = [];
  const fetch: GhApiFetcher = (args) => {
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const path = args.find((arg) => arg.startsWith("repos/"))!;
    if (path.endsWith("/git/commits")) commits.push(JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")).message);
    if (path.includes("/git/refs/heads/")) refs.push(path.split("/git/refs/heads/")[1]!);
    if (path.includes("/pulls?")) return [];
    if (path.endsWith("/pulls")) {
      pulls.push({ head: field("head"), body: field("body") });
      return { number: 1, html_url: "https://github.com/craigoley/remudero-site/pull/1" };
    }
    return { sha: "s" };
  };
  const outcome = await syncFieldNoteSiteImport({ workRoot: join(repo.dir, "work"), nowIso: NOW,
    exportCandidate: () => ({ state: "candidate", note: NOTE }) },
  { siteUrl: pathToFileURL(repo.dir).href, fetch, writeProof: async () => ({ ok: true }) });
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  return { pull: pulls[0]!, refs, commit: commits[0]! };
}

const reviewLines = (body: string) => body.split("\n").filter((line) => line.startsWith("- Review:"));

test("W1-T17710 criterion 1: an import of approved data files opens on the branch the fleet may merge and says so", async (t) => {
  const { pull, refs, commit } = await importWriting(t, ["data/model-field-note.json", "data/model-field-note-history.json"]);
  assert.equal(pull.head, SITE_CONSENTED_DATA_BRANCH);
  assert.deepEqual(refs, [SITE_CONSENTED_DATA_BRANCH]);
  assert.equal(reviewLines(pull.body!).length, 1, "the site's own owner-merge line is replaced, never contradicted");
  assert.match(reviewLines(pull.body!)[0]!, /owner approved for standing publication on 2026-12-21/);
  assert.doesNotMatch(pull.body!, /owner merge of this PR/);
  assert.match(pull.body!, /### Acceptance\n- kept/, "the rest of the site's summary is kept");
  assert.match(commit, /standing approval of 2026-12-21/);
});

test("W1-T17710 criterion 2: one file outside the approved list holds the whole import for the owner", async (t) => {
  const { pull, refs, commit } = await importWriting(t, ["data/model-field-note.json", "data/a-new-kind.json"]);
  assert.equal(pull.head, SITE_IMPORT_BRANCH);
  assert.deepEqual(refs, [SITE_IMPORT_BRANCH]);
  assert.deepEqual(reviewLines(pull.body!), ["- Review: the fleet reviews this PR; the owner merge of this PR is the only publication gate."]);
  assert.match(commit, /only the owner merges it/);
  assert.equal(siteImportBranchFor([]), SITE_IMPORT_BRANCH, "nothing known about the files is not an approval");
  for (const file of ["data/model-guidance.json", "app/field-trials/page.tsx", "data/../app/page.tsx"]) {
    assert.equal(siteImportBranchFor([...SITE_CONSENTED_DATA_FILES, file]), SITE_IMPORT_BRANCH, file);
  }
});

test("W1-T17710 criterion 3: the sweep and the review arm merge the approved-data head and still hold the owner's", async () => {
  const view = (headRefName: string): OpenPrView => ({ prNumber: 7, headRefName, headSha: "b".repeat(40),
    prUrl: "https://github.com/craigoley/remudero-site/pull/7", autoMergeArmed: false, reviewState: "success", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(), body: "" });
  const arm = async (headRefName: string) => {
    const calls: string[] = [];
    const outcome = await armIfVerdictPermitsAsync({ state: "success", capped: false, planOnly: false },
      { prUrl: view(headRefName).prUrl, taskId: "PR-7", headSha: "b".repeat(40), ledgerPath: join(tmpdir(), "consented-unused.ndjson"),
        headRefName, log: () => {}, repoMode: "live" }, { arm: (url) => { calls.push(url); return "armed"; }, ledgerLines: () => [] });
    return [outcome, calls.length];
  };
  assert.equal(isOwnerMergeOnlyHead(SITE_CONSENTED_DATA_BRANCH), false);
  assert.equal(deriveDisposition(view(SITE_CONSENTED_DATA_BRANCH)).disposition, "mergeable");
  assert.deepEqual(await arm(SITE_CONSENTED_DATA_BRANCH), ["armed", 1]);
  assert.equal(deriveDisposition(view(SITE_IMPORT_BRANCH)).blocker, "operator-hold");
  assert.deepEqual(await arm(SITE_IMPORT_BRANCH), ["skipped", 0]);
});
