import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { CROSS_LAB_PREFERENCE_LIVE_AT } from "#src/lib/field-trials-cross-lab-review.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { SITE_CONSENTED_DATA_BRANCH, SITE_CROSS_LAB_REVIEW_FILE, SITE_CROSS_LAB_REVIEW_SCRIPT, SITE_STAGE_SCRIPT,
  syncFieldNoteSiteImport, type FieldNoteExport, type SiteCrossLabReviewSource } from "#src/lib/field-trials-site-import.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = "2026-12-06T22:00:00.000Z";
const NOTE = { releaseId: "fn-2026-12-05-2026-12-06-abc", asOf: "2026-12-06T12:00:00.000Z" } as ModelFieldNoteBody;
const SITE_SUMMARY = `## Daily field note candidate: ${NOTE.releaseId}\n\n- Window: 2026-12-05 to 2026-12-06 UTC.\n`;
const REVIEW = "- Review: every file here is a kind of data the owner approved for standing publication on 2026-12-21; the fleet merges this PR once its checks and review pass.";
const BRANCH = SITE_CONSENTED_DATA_BRANCH;
const PR = { number: 600, html_url: "https://github.com/craigoley/remudero-site/pull/600" };
const CROSS_LAB_REVIEW: SiteCrossLabReviewSource = {
  receipts: ["owner-2026-10-27-craig-oley"],
  derivation: { state: "derived", withheldRows: 0, input: {
    asOf: NOTE.asOf, windowStart: CROSS_LAB_PREFERENCE_LIVE_AT,
    steering: { preferred: 10, crossLab: 10, sameLabFallback: 0 },
    steeringByReason: { steered: 10, callerExclusion: 0, mixedWriters: 0, unknownWriter: 0, fallback: 0 },
    rows: [{ writerLab: "anthropic", reviewerLab: "openai", reviewerModel: "gpt-6.2-sol", firstReviews: 10, firstPasses: 9, costUsd: 1 }],
    cohorts: [],
  } },
};

function siteFixture(t: TestContext, mode: "staged" | "unchanged") {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "w1-t16847-site" });
  mkdirSync(join(repo.dir, "data"));
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, "data/model-field-note-history.json"), '{"releases":[]}\n');
  writeFileSync(join(repo.dir, SITE_CROSS_LAB_REVIEW_FILE), "{}\n");
  writeFileSync(join(repo.dir, SITE_CROSS_LAB_REVIEW_SCRIPT), `import { readFileSync, writeFileSync } from "node:fs";
const [inputPath, consentAt, outputPath] = process.argv.slice(2);
const { asOf, rows } = JSON.parse(readFileSync(inputPath, "utf8"));
writeFileSync(outputPath, JSON.stringify({ schema: "cross-lab-review-v1", asOf, consentAt, rows }, null, 2) + "\\n");
`);
  writeFileSync(join(repo.dir, SITE_STAGE_SCRIPT), `import { readFileSync, writeFileSync } from "node:fs";
const [flag, candidatePath, summaryPath] = process.argv.slice(2);
if (flag !== "--daily-stage") process.exit(2);
if (${JSON.stringify(mode)} === "unchanged") {
  console.log(JSON.stringify({ outcome: "unchanged" }));
  process.exit(3);
}
const note = readFileSync(candidatePath, "utf8");
writeFileSync("data/model-field-note.json", note);
writeFileSync(summaryPath, ${JSON.stringify(SITE_SUMMARY)});
console.log(JSON.stringify({ outcome: "staged" }));
`);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  return repo.dir;
}

async function importPass(t: TestContext, exported: FieldNoteExport, mode: "staged" | "unchanged", existingPr = false) {
  const site = siteFixture(t, mode);
  const calls: string[] = [];
  const pullWrites: { method: string; path: string; title?: string; body?: string; head?: string; base?: string }[] = [];
  const files: string[] = [];
  const commits: string[] = [];
  const fetch: GhApiFetcher = (args) => {
    const method = args[1] === "--method" ? args[2]! : "GET";
    const path = (method === "GET" ? args[1]! : args[3]!).replace(/^repos\/craigoley\/remudero-site\//, "");
    calls.push(`${method} ${path}`);
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const input = args.includes("--input") ? JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")) : undefined;
    if (method === "POST" && path === "git/trees") {
      files.push(...input.tree.map((entry: { path: string }) => entry.path));
      return { sha: "tree-1" };
    }
    if (method === "POST" && path === "git/commits") {
      commits.push(input.message);
      return { sha: "commit-1" };
    }
    if (method === "PATCH" && path === `git/refs/heads/${BRANCH}`) {
      if (existingPr) return {};
      throw new Error("gh: Reference does not exist (HTTP 422)");
    }
    if (method === "POST" && path === "git/refs") return {};
    if (method === "GET" && path === `pulls?head=craigoley:${BRANCH}&state=open`) return existingPr ? [PR] : [];
    if ((method === "POST" && path === "pulls") || (method === "PATCH" && path === `pulls/${PR.number}`)) {
      pullWrites.push({ method, path, title: field("title"), body: field("body"), head: field("head"), base: field("base") });
      return PR;
    }
    throw new Error(`unexpected GitHub call: ${method} ${path}`);
  };
  const outcome = await syncFieldNoteSiteImport({ workRoot: join(site, "work"), nowIso: NOW,
    exportCandidate: () => exported, crossLabReview: CROSS_LAB_REVIEW },
  { siteUrl: pathToFileURL(site).href, fetch, writeProof: async () => ({ ok: true }) });
  assert.equal(pullWrites.length, 1, JSON.stringify(outcome));
  assert.equal(commits.length, 1);
  return { outcome, calls, files, pull: pullWrites[0]!, commit: commits[0]! };
}

test("W1-T16847 criterion 1: a withheld note opens a data refresh PR with the publication gate", async (t) => {
  const { outcome, files, pull } = await importPass(t, { state: "withheld", reason: "no-publishable-row" }, "unchanged");
  assert.equal(outcome.state, "staged");
  assert.equal(pull.method, "POST");
  assert.deepEqual(files, [SITE_CROSS_LAB_REVIEW_FILE]);
  assert.deepEqual([pull.title, pull.body?.split("\n").find((line) => line.startsWith("- Review:"))],
    ["feat(field-trials): refresh daily field-trials data data-2026-12-06", REVIEW]);
  assert.doesNotMatch(pull.body!, /is the review/);
});

test("W1-T16847 criterion 2: an unchanged note updates the PR and commit with the data refresh title", async (t) => {
  const { outcome, files, pull, commit } = await importPass(t, { state: "candidate", note: NOTE }, "unchanged", true);
  assert.ok(outcome.state === "staged" && outcome.pr === "updated");
  assert.deepEqual(files, [SITE_CROSS_LAB_REVIEW_FILE]);
  assert.deepEqual([pull.method, pull.path], ["PATCH", `pulls/${PR.number}`]);
  assert.deepEqual([pull.title, pull.body?.split("\n").find((line) => line.startsWith("- Review:"))],
    [`feat(field-trials): refresh daily field-trials data ${NOTE.releaseId}`, REVIEW]);
  assert.equal(commit.split("\n")[0], pull.title);
  assert.doesNotMatch(pull.body!, /is the review/);
});

test("W1-T16847 criterion 3: a staged note preserves the site summary and the existing publication flow", async (t) => {
  const { outcome, calls, files, pull, commit } = await importPass(t, { state: "candidate", note: NOTE }, "staged");
  assert.equal(pull.title, `feat(field-trials): stage daily field note ${NOTE.releaseId}`);
  assert.equal(commit.split("\n")[0], pull.title);
  assert.equal(pull.body?.slice(0, SITE_SUMMARY.length), SITE_SUMMARY);
  assert.deepEqual([pull.head, pull.base], [BRANCH, "main"]);
  assert.deepEqual(files, ["data/cross-lab-review.json", "data/model-field-note.json"]);
  assert.deepEqual(calls, ["POST git/trees", "POST git/commits", `PATCH git/refs/heads/${BRANCH}`, "POST git/refs",
    `GET pulls?head=craigoley:${BRANCH}&state=open`, "POST pulls"]);
  assert.deepEqual(outcome, { state: "staged", releaseId: NOTE.releaseId, pr: "opened", prUrl: PR.html_url, prNumber: PR.number,
    files, crossLabReview: { state: "written", consentAt: "2026-10-27T23:59:59.999Z", withheldRows: 0 } });
});
