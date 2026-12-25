import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEP_REVIEW_ENGINE_REVISION,
  ACTION_SHA_PIN_CHANGE_RE,
  DEPENDABOT_IGNORE_MAJOR_COMMAND,
  buildDepReviewEscalation,
  changedFilesInDiff,
  decideDepReview,
  depReviewMigrationSubmissionKey,
  isDependabotAuthor,
  isActionShaPinOnlyDiff,
  isDependencyDeclarationPath,
  isManifestPath,
  majorMigrationBumps,
  offendingFiles,
  overallSemverLevel,
  parseAnchoredVersionBumps,
  parseDependabotBumpFacts,
  parseVersionBumps,
  renderDepReviewMigrationFeedback,
  redChecks,
  type DepReviewCheck,
  CONVENTIONAL_TITLE_PREFIX_RE,
} from "#src/lib/dep-review.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { ghShim } from "#test/helpers/gh-shim.js";

// ── Recorded fixtures (acceptance #1, the FALSIFIER) ────────────────────────
// These are RECORDED, not invented: live Dependabot PRs #80 (patch, grouped) and
// #81 (major) on craigoley/remudero, captured via `gh pr view`/`gh pr diff`
// (2026-07-15). A synthetic non-dependabot author and a synthetic source-touching
// diff round out the REFUSE branch (no such PR exists to record — refusing one is
// the point).

// PR #80 — "build(deps): bump @anthropic-ai/claude-agent-sdk from 0.3.209 to
// 0.3.210 in the npm-minor-and-patch group" — a grouped PATCH bump (0.3.209->0.3.210
// changes only the third component; the "npm-minor-and-patch" GROUP name covers both
// minor and patch update-types, it does not mean every bump in it is minor).
const PR80_TITLE = "build(deps): bump @anthropic-ai/claude-agent-sdk from 0.3.209 to 0.3.210 in the npm-minor-and-patch group";
// W1-T9828: the recorded title is 105 characters, so a command pass retitles it first; check-selection tests drive the fitted one.
const PR80_FITTED_TITLE = "build(deps): bump @anthropic-ai/claude-agent-sdk from 0.3.209 to 0.3.210";
const PR80_BODY = `Bumps the npm-minor-and-patch group with 1 update: [@anthropic-ai/claude-agent-sdk](https://github.com/anthropics/claude-agent-sdk-typescript).

Updates \`@anthropic-ai/claude-agent-sdk\` from 0.3.209 to 0.3.210
<details>
<summary>Release notes</summary>
<p><em>Sourced from <a href="https://github.com/anthropics/claude-agent-sdk-typescript/releases">@​anthropic-ai/claude-agent-sdk's releases</a>.</em></p>
<blockquote>
<h2>v0.3.210</h2>
<h2>What's changed</h2>
<ul>
<li>Added <code>timedOutAfterMs</code> to <code>BashToolOutput</code>, set when a command is auto-backgrounded on timeout</li>
</ul>
</blockquote>
</details>`;
const PR80_DIFF = `diff --git a/package-lock.json b/package-lock.json
index 68e22fa..8daeb9c 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -9,7 +9,7 @@
       "version": "0.0.0-pre-alpha",
       "dependencies": {
-        "@anthropic-ai/claude-agent-sdk": "^0.3.209",
+        "@anthropic-ai/claude-agent-sdk": "^0.3.210",
diff --git a/package.json b/package.json
index 1234567..89abcde 100644
--- a/package.json
+++ b/package.json
@@ -20,7 +20,7 @@
   "dependencies": {
-    "@anthropic-ai/claude-agent-sdk": "^0.3.209",
+    "@anthropic-ai/claude-agent-sdk": "^0.3.210",
`;

// PR #81 — "build(deps-dev): bump @types/node from 22.20.1 to 26.1.1" — a MAJOR bump.
const PR81_TITLE = "build(deps-dev): bump @types/node from 22.20.1 to 26.1.1";
const PR81_BODY = `Bumps [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/HEAD/types/node) from 22.20.1 to 26.1.1.
<details>
<summary>Commits</summary>
<ul>
<li>See full diff in <a href="https://github.com/DefinitelyTyped/DefinitelyTyped/commits/HEAD/types/node">compare view</a></li>
</ul>
</details>`;
const PR81_DIFF = `diff --git a/package-lock.json b/package-lock.json
index 68e22fa..5061081 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -18,7 +18,7 @@
       "devDependencies": {
-        "@types/node": "^22.20.1"
+        "@types/node": "^26.1.1"
       },
diff --git a/package.json b/package.json
index 1234567..89abcde 100644
--- a/package.json
+++ b/package.json
@@ -20,7 +20,7 @@
   "devDependencies": {
-    "@types/node": "^22.20.1"
+    "@types/node": "^26.1.1"
`;

// Recorded from Dependabot PRs #8020/#8021: GitHub Action refs move from one full SHA to another,
// while the exact action identity and upstream release comment remain v2.6.0.
const OSV_PIN_OLD_SHA = "7f58dd6750d78fc29a900ba64b1a0f946f62fba4";
const OSV_PIN_NEW_SHA = "8ac9e5ce44cc7178e0e04229a91bdcc003166e57";
const OSV_SCANNER_PIN_BODY = `Bumps [google/osv-scanner-action/osv-scanner-action](https://github.com/google/osv-scanner-action) from ${OSV_PIN_OLD_SHA} to ${OSV_PIN_NEW_SHA}.`;
const OSV_REPORTER_PIN_BODY = `Bumps [google/osv-scanner-action/osv-reporter-action](https://github.com/google/osv-scanner-action) from ${OSV_PIN_OLD_SHA} to ${OSV_PIN_NEW_SHA}.`;
const OSV_SCANNER_PIN_DIFF = `diff --git a/.github/workflows/osv-scanner-pr.yml b/.github/workflows/osv-scanner-pr.yml
index a6d6ef417..14ce34b4d 100644
--- a/.github/workflows/osv-scanner-pr.yml
+++ b/.github/workflows/osv-scanner-pr.yml
@@ -41,7 +41,7 @@ jobs:
-        uses: google/osv-scanner-action/osv-scanner-action@${OSV_PIN_OLD_SHA} # v2.6.0
+        uses: google/osv-scanner-action/osv-scanner-action@${OSV_PIN_NEW_SHA} # v2.6.0
@@ -59,7 +59,7 @@ jobs:
-        uses: google/osv-scanner-action/osv-scanner-action@${OSV_PIN_OLD_SHA} # v2.6.0
+        uses: google/osv-scanner-action/osv-scanner-action@${OSV_PIN_NEW_SHA} # v2.6.0
`;
const OSV_REPORTER_PIN_DIFF = `diff --git a/.github/workflows/osv-scanner-pr.yml b/.github/workflows/osv-scanner-pr.yml
index a6d6ef417..0950adae5 100644
--- a/.github/workflows/osv-scanner-pr.yml
+++ b/.github/workflows/osv-scanner-pr.yml
@@ -81,7 +81,7 @@ jobs:
-        uses: google/osv-scanner-action/osv-reporter-action@${OSV_PIN_OLD_SHA} # v2.6.0
+        uses: google/osv-scanner-action/osv-reporter-action@${OSV_PIN_NEW_SHA} # v2.6.0
`;

const GREEN_CHECKS: DepReviewCheck[] = [
  { name: "scan-pr", conclusion: "SKIPPED" }, // OSV-Scanner (PR): skips for dependabot[bot] (recon, PR #81)
  { name: "ci", conclusion: "SUCCESS" },
  { name: "Review", conclusion: "SUCCESS" }, // Dependency Review
];

// GraphQL (`gh pr view --json author`) reports Dependabot as `app/dependabot` —
// recon on live PRs #80/#81. The REST API instead reports `dependabot[bot]`;
// both must normalise to the same author.
const DEPENDABOT_GRAPHQL_AUTHOR = { login: "app/dependabot" };
const DEPENDABOT_REST_AUTHOR = { login: "dependabot[bot]" };

test("isDependabotAuthor: matches both the GraphQL (app/dependabot) and REST (dependabot[bot]) spellings", () => {
  assert.equal(isDependabotAuthor(DEPENDABOT_GRAPHQL_AUTHOR), true);
  assert.equal(isDependabotAuthor(DEPENDABOT_REST_AUTHOR), true);
  assert.equal(isDependabotAuthor({ login: "craigoley" }), false);
});

test("overallSemverLevel: PR #80's grouped title+body parses as patch", () => {
  assert.equal(overallSemverLevel(PR80_TITLE, PR80_BODY), "patch");
});

test("overallSemverLevel: PR #81's title+body parses as major", () => {
  assert.equal(overallSemverLevel(PR81_TITLE, PR81_BODY), "major");
});

test("overallSemverLevel: a grouped PR with ANY major constituent classifies the WHOLE group", () => {
  const groupedBody = "Updates `a` from 1.0.0 to 1.0.1\nUpdates `b` from 2.0.0 to 3.0.0\n";
  assert.equal(overallSemverLevel("Bump the group with 2 updates", groupedBody), "major");
});

test("overallSemverLevel: no parseable bump anywhere is unknown (fail closed)", () => {
  assert.equal(overallSemverLevel("chore: tidy up", "nothing to parse here"), "unknown");
});

test("parseVersionBumps: one pair per constituent, in title-order", () => {
  assert.deepEqual(parseVersionBumps("from 1.0.0 to 1.1.0, then from 1.1.0 to 2.0.0"), ["minor", "major"]);
});

test("isManifestPath / changedFilesInDiff / offendingFiles: PR #80/#81 diffs are fully confined to package.json + package-lock.json", () => {
  assert.deepEqual(changedFilesInDiff(PR80_DIFF), ["package-lock.json", "package.json"]);
  assert.ok(isManifestPath("package.json"));
  assert.ok(isManifestPath("package-lock.json"));
  assert.deepEqual(offendingFiles(PR80_DIFF), []);
  assert.deepEqual(offendingFiles(PR81_DIFF), []);
});

test("isManifestPath: a grouped actions bump touching a workflow file is confined; arbitrary source is not", () => {
  assert.ok(isManifestPath(".github/workflows/ci.yml"));
  assert.equal(isManifestPath("src/lib/dep-review.ts"), false);
});

test("offendingFiles reads the real workspace declaration and deploy dependency surfaces", () => {
  assert.equal(isDependencyDeclarationPath("packages/api-client/package.json"), true);
  assert.equal(isDependencyDeclarationPath("deploy/package.json"), true);
  assert.equal(isDependencyDeclarationPath("deploy/package-lock.json"), true);
  assert.equal(isDependencyDeclarationPath("deploy/Dockerfile"), true);
  const diff = [
    "diff --git a/packages/api-client/package.json b/packages/api-client/package.json",
    "--- a/packages/api-client/package.json",
    "+++ b/packages/api-client/package.json",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/deploy/Dockerfile b/deploy/Dockerfile",
    "--- a/deploy/Dockerfile",
    "+++ b/deploy/Dockerfile",
    "@@ -1 +1 @@",
    "-FROM node:22",
    "+FROM node:26",
    "",
  ].join("\\n");
  assert.deepEqual(offendingFiles(diff), []);
});

// ── Regressions found in review (W1-T54): a DELETED or purely-RENAMED source
// file carries no `+++ b/<path>` header, so it must still be caught. ──────────

test("changedFilesInDiff: a DELETED source file (+++ /dev/null) is still named, via its --- a/<path> header", () => {
  const deleteDiff = `diff --git a/src/lib/old.ts b/src/lib/old.ts
deleted file mode 100644
--- a/src/lib/old.ts
+++ /dev/null
@@ -1,1 +0,0 @@
-export const x = 1;
`;
  assert.deepEqual(changedFilesInDiff(deleteDiff), ["src/lib/old.ts"]);
  assert.deepEqual(offendingFiles(deleteDiff), ["src/lib/old.ts"]);
});

test("changedFilesInDiff: a pure RENAME (no content change, no +++/--- lines) is still named, via rename from/to", () => {
  const renameDiff = `diff --git a/src/lib/old.ts b/src/lib/new.ts
similarity index 100%
rename from src/lib/old.ts
rename to src/lib/new.ts
`;
  assert.deepEqual(changedFilesInDiff(renameDiff).sort(), ["src/lib/new.ts", "src/lib/old.ts"]);
  assert.deepEqual(offendingFiles(renameDiff).sort(), ["src/lib/new.ts", "src/lib/old.ts"]);
});

test("redChecks: SKIPPED/SUCCESS are clean; a real failure conclusion is red", () => {
  assert.deepEqual(redChecks(GREEN_CHECKS), []);
  assert.deepEqual(redChecks([{ name: "ci", conclusion: "FAILURE" }]), ["ci"]);
});

// ── Regression (W1-T54 review): a legacy commit-STATUS entry (the shape
// remudero-review itself is posted in — the Statuses API, not the Checks API)
// reports its result on `state`, not `conclusion`. A re-run of this lane against
// a PR that already carries one must still catch a red `state`. ──────────────
test("redChecks: a legacy commit-status entry (context/state, no conclusion) is read via state", () => {
  // W1-T3244: the example context changed from `remudero-review` to `ci-gate`. What this case
  // proves — that a legacy commit STATUS is read through `state` rather than `conclusion` — is
  // unchanged and needs no particular name; `remudero-review` is now excluded by name as the
  // status this lane itself publishes, so it can no longer stand in for "some red status".
  assert.deepEqual(redChecks([{ context: "ci-gate", state: "failure".toUpperCase() }]), ["ci-gate"]);
  assert.deepEqual(redChecks([{ context: "ci-gate", state: "success" }]), []);
});

// ── The three branches (acceptance #1) ──────────────────────────────────────

test("decideDepReview: PR #80 (patch, grouped, confined, gates green) -> ARM", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: PR80_TITLE,
    body: PR80_BODY,
    diff: PR80_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.decision, "arm");
  assert.equal(r.semverLevel, "patch");
  assert.deepEqual(r.offendingFiles, []);
  assert.deepEqual(r.redChecks, []);
});

test("decideDepReview: recorded #8020/#8021 action SHA refreshes arm as pin-only, not as semver patches", () => {
  const cases = [
    [8020, "chore(deps): bump OSV scanner action pin", OSV_SCANNER_PIN_BODY, OSV_SCANNER_PIN_DIFF],
    [8021, "chore(deps): bump OSV reporter action pin", OSV_REPORTER_PIN_BODY, OSV_REPORTER_PIN_DIFF],
  ] as const;
  for (const [number, title, body, diff] of cases) {
    assert.equal(isActionShaPinOnlyDiff(diff), true, `PR #${number}'s diff must prove a SHA-only refresh`);
    const r = decideDepReview({ author: DEPENDABOT_GRAPHQL_AUTHOR, title, body, diff, checks: GREEN_CHECKS });
    assert.equal(r.decision, "arm", `PR #${number} should pass only the pin-only classification`);
    assert.equal(r.semverLevel, "unknown", "a pin refresh is not mislabeled as a semver patch");
    assert.equal(r.pinOnly, true);
    assert.deepEqual(r.offendingFiles, []);
    assert.deepEqual(r.redChecks, []);
    assert.match(r.reason, /pin-only GitHub Actions SHA refresh/);
  }
});

test("ACTION_SHA_PIN_CHANGE_RE matches a full-SHA action pin with a release annotation and refuses an unpinned ref", () => {
  const pinned = `+ uses: google/osv-scanner-action/osv-scanner-action@${OSV_PIN_NEW_SHA} # v2.6.0`;
  const unpinned = "+ uses: google/osv-scanner-action/osv-scanner-action@v2 # v2.6.0";
  assert.equal(ACTION_SHA_PIN_CHANGE_RE.exec(pinned)?.[2], "google/osv-scanner-action/osv-scanner-action");
  assert.equal(ACTION_SHA_PIN_CHANGE_RE.exec(unpinned), null);
});

test("a pin-only candidate with any non-pin edit, changed release annotation, or changed action identity still escalates", () => {
  const changedReleaseAnnotation = OSV_SCANNER_PIN_DIFF.replace(/(^\+.*# )v2\.6\.0$/gm, "$1v2.7.0");
  const changedActionIdentity = OSV_SCANNER_PIN_DIFF.replace(/^\+.*osv-scanner-action@/gm, (line) => line.replace("osv-scanner-action@", "other-action@"));
  const mismatchedShaSummary = OSV_SCANNER_PIN_BODY.replace(OSV_PIN_NEW_SHA, OSV_PIN_OLD_SHA);
  const nonPinEdit = `${OSV_SCANNER_PIN_DIFF}@@ -90,1 +90,1 @@\n-timeout-minutes: 5\n+timeout-minutes: 6\n`;
  const unpairedEdit = `${OSV_SCANNER_PIN_DIFF}@@ -90,0 +90,1 @@\n+timeout-minutes: 6\n`;
  for (const diff of [changedReleaseAnnotation, changedActionIdentity, nonPinEdit, unpairedEdit]) {
    assert.equal(isActionShaPinOnlyDiff(diff), false);
    const r = decideDepReview({
      author: DEPENDABOT_GRAPHQL_AUTHOR,
      title: "chore(deps): bump OSV scanner action pin",
      body: OSV_SCANNER_PIN_BODY,
      diff,
      checks: GREEN_CHECKS,
    });
    assert.equal(r.decision, "escalate");
    assert.equal(r.semverLevel, "unknown");
    assert.equal(r.pinOnly, false);
  }
  const mismatchedSummary = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: "chore(deps): bump OSV scanner action pin",
    body: OSV_REPORTER_PIN_BODY,
    diff: OSV_SCANNER_PIN_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(mismatchedSummary.decision, "escalate", "the bot summary must name the action and SHA pair changed by the diff");
  assert.equal(mismatchedSummary.pinOnly, false);
  const mismatchedSha = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: "chore(deps): bump OSV scanner action pin",
    body: mismatchedShaSummary,
    diff: OSV_SCANNER_PIN_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(mismatchedSha.decision, "escalate", "the bot summary's old/new SHAs must match the workflow diff");
  assert.equal(mismatchedSha.pinOnly, false);
});

test("a parseable semver major still wins over a pin-shaped workflow diff", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: "chore(deps): bump google/osv-scanner-action/osv-scanner-action from 2.6.0 to 3.0.0",
    body: "Bumps [google/osv-scanner-action/osv-scanner-action](https://github.com/google/osv-scanner-action) from 2.6.0 to 3.0.0.",
    diff: OSV_SCANNER_PIN_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.decision, "migrate");
  assert.equal(r.semverLevel, "major");
  assert.equal(r.pinOnly, false);
});

test("verified pin-only updates still HOLD when any required check is red", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: "chore(deps): bump OSV scanner action pin",
    body: OSV_SCANNER_PIN_BODY,
    diff: OSV_SCANNER_PIN_DIFF,
    checks: [{ name: "ci-gate", conclusion: "FAILURE" }],
  });
  assert.equal(r.decision, "hold");
  assert.equal(r.pinOnly, true);
  assert.deepEqual(r.redChecks, ["ci-gate"]);
});

test("decideDepReview: PR #81 (major, confined, gates green) -> MIGRATE, no auto-merge", () => {
  const r = decideDepReview({
    author: DEPENDABOT_REST_AUTHOR,
    title: PR81_TITLE,
    body: PR81_BODY,
    diff: PR81_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.decision, "migrate");
  assert.equal(r.semverLevel, "major");
  assert.deepEqual(r.migrationBumps.map((b) => [b.dependency, b.fromVersion, b.toVersion, b.targetMajor]), [
    ["@types/node", "22.20.1", "26.1.1", 26],
  ]);
  assert.match(r.reason, /MAJOR/);
});

test("decideDepReview: a dep PR whose diff touches SOURCE files outside manifests -> REFUSE (no review posted)", () => {
  const diffWithSource = PR80_DIFF + `diff --git a/src/lib/worker.ts b/src/lib/worker.ts
--- a/src/lib/worker.ts
+++ b/src/lib/worker.ts
@@ -1,1 +1,1 @@
-old
+new
`;
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: PR80_TITLE,
    body: PR80_BODY,
    diff: diffWithSource,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.decision, "refuse");
  assert.deepEqual(r.offendingFiles, ["src/lib/worker.ts"]);
  assert.match(r.reason, /outside the manifest\/lockfile allowlist/);
});

test("decideDepReview: a non-Dependabot author -> REFUSE, even over an otherwise-clean dependency-shaped diff", () => {
  const r = decideDepReview({
    author: { login: "craigoley" },
    title: PR80_TITLE,
    body: PR80_BODY,
    diff: PR80_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.decision, "refuse");
  assert.match(r.reason, /not dependabot\[bot\]/);
});

test("decideDepReview: an unparseable semver level is treated like a major -> ESCALATE (fail closed)", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: "Bump something",
    body: "no version pairs in here",
    diff: PR80_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.decision, "escalate");
  assert.equal(r.semverLevel, "unknown");
});

test("decideDepReview: a parseable major proposal reaches MIGRATE even when required checks are red", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: PR81_TITLE,
    body: PR81_BODY,
    diff: PR81_DIFF,
    checks: [{ name: "ci", conclusion: "FAILURE" }],
  });
  assert.equal(r.decision, "migrate");
  assert.deepEqual(r.redChecks, ["ci"]);
  assert.equal(r.migrationBumps[0].dependency, "@types/node");
});

test("decideDepReview: a confined, correctly-authored, patch-level PR with a RED required check -> HOLD (nothing posted, try later)", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: PR80_TITLE,
    body: PR80_BODY,
    diff: PR80_DIFF,
    checks: [{ name: "ci", conclusion: "FAILURE" }],
  });
  assert.equal(r.decision, "hold");
  assert.deepEqual(r.redChecks, ["ci"]);
});

test("decideDepReview: a confined, correctly-authored, minor-level PR with a RED required check -> HOLD too", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: "build(deps): bump left-pad from 1.2.3 to 1.3.0",
    body: "Bumps [left-pad](https://example.test/left-pad) from 1.2.3 to 1.3.0.",
    diff: PR80_DIFF,
    checks: [{ name: "ci", conclusion: "FAILURE" }],
  });
  assert.equal(r.decision, "hold");
  assert.equal(r.semverLevel, "minor");
});

test("decideDepReview: an unparseable proposal still ESCALATES even with red checks", () => {
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: "Bump something",
    body: "no version pairs in here",
    diff: PR80_DIFF,
    checks: [{ name: "ci", conclusion: "FAILURE" }],
  });
  assert.equal(r.decision, "escalate");
  assert.equal(r.semverLevel, "unknown");
});

test("decideDepReview: refuse takes priority over gate-redness (author/diff are checked first — no gate-polling for a PR that is refused anyway)", () => {
  const r = decideDepReview({
    author: { login: "someone-else" },
    title: PR80_TITLE,
    body: PR80_BODY,
    diff: PR80_DIFF,
    checks: [{ name: "ci", conclusion: "FAILURE" }],
  });
  assert.equal(r.decision, "refuse");
});

// ── The MANUAL escalation (release notes travel with the issue) ────────────

test("buildDepReviewEscalation: class MANUAL, no-auto-merge language, and the PR body (release notes) travel into the issue detail", () => {
  const e = buildDepReviewEscalation({
    prUrl: "https://github.com/craigoley/remudero/pull/81",
    prNumber: 81,
    title: PR81_TITLE,
    body: PR81_BODY,
    semverLevel: "major",
  });
  assert.equal(e.class, "MANUAL");
  assert.match(e.detail, /26\.1\.1/);
  assert.match(e.detail, /NOT armed/);
  assert.ok(e.options.length >= 2, "escalate() refuses zero-option escalations — this must carry real choices");
  assert.match(e.options[0].detail, /never auto-merge/);
  assert.equal(e.recommendation, "merge");
});

// ── anchored parsing: embedded release-notes must never classify THIS PR (#533 false-major) ──

const PR533_SHAPE_BODY = [
  "Bumps the actions-minor-and-patch group with 4 updates.",
  "",
  "Updates `actions/checkout` from 7.0.0 to 7.0.1",
  "<details><summary>Commits</summary>",
  "<li>Bump docker/login-action from 3.3.0 to 4.2.0 (#2479)</li>",
  "<li>Bump docker/build-push-action from 6.5.0 to 7.2.0 (#2478)</li>",
  "</details>",
  "Updates `github/codeql-action/init` from 4.37.0 to 4.37.3",
  "Updates `github/codeql-action/analyze` from 4.37.0 to 4.37.3",
].join("\n");

test("overallSemverLevel: a grouped PATCH PR whose embedded changelogs quote OTHER projects' MAJOR bumps classifies patch, not major (the #533 false-major)", () => {
  assert.equal(overallSemverLevel("chore(deps): bump the actions-minor-and-patch group with 4 updates", PR533_SHAPE_BODY), "patch");
});

test("overallSemverLevel: a genuine MAJOR on Dependabot's own Updates line still escalates the whole group", () => {
  const body = PR533_SHAPE_BODY + "\nUpdates `left-pad` from 1.3.0 to 2.0.0";
  assert.equal(overallSemverLevel("chore(deps): bump the actions group with 5 updates", body), "major");
});

test("overallSemverLevel: a single-dependency 'Bumps [pkg] from X to Y' body line still parses (the non-grouped shape)", () => {
  assert.equal(overallSemverLevel("chore(deps): bump lodash from 4.17.20 to 4.17.21", "Bumps [lodash](https://github.com/lodash/lodash) from 4.17.20 to 4.17.21."), "patch");
});

test("parseAnchoredVersionBumps: prose-only from/to pairs yield NOTHING — mid-changelog quotes are somebody else's bumps", () => {
  assert.deepEqual(parseAnchoredVersionBumps("<li>Bump strip-ansi from 6.0.1 to 7.2.0</li>"), []);
});

test("parseDependabotBumpFacts: dependency facts come from the title and anchored summary lines only", () => {
  assert.deepEqual(parseDependabotBumpFacts(PR81_TITLE, PR81_BODY), [
    {
      dependency: "@types/node",
      fromVersion: "22.20.1",
      toVersion: "26.1.1",
      level: "major",
      targetMajor: 26,
    },
  ]);
  assert.deepEqual(majorMigrationBumps(PR81_TITLE, PR81_BODY).map((b) => `${b.dependency}@${b.targetMajor}`), [
    "@types/node@26",
  ]);
});

test("depReviewMigrationSubmissionKey: #81 and #3654 shapes converge on one dependency target-major key", () => {
  const pr81 = majorMigrationBumps(PR81_TITLE, PR81_BODY);
  const pr3654 = majorMigrationBumps(
    "build(deps-dev): bump @types/node from 22.20.1 to 26.4.0",
    "Bumps [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/HEAD/types/node) from 22.20.1 to 26.4.0.",
  );
  assert.equal(
    depReviewMigrationSubmissionKey("CraigOley", "Remudero", pr81),
    depReviewMigrationSubmissionKey("craigoley", "remudero", pr3654),
  );
});

test("renderDepReviewMigrationFeedback: raw evidence carries PR URL, versions, red checks and release notes", () => {
  const raw = renderDepReviewMigrationFeedback({
    prUrl: "https://github.com/craigoley/remudero/pull/3654",
    prNumber: 3654,
    title: "build(deps-dev): bump @types/node from 22.20.1 to 26.4.0",
    body: PR81_BODY,
    bumps: majorMigrationBumps(PR81_TITLE, PR81_BODY),
    redChecks: ["ci-shard 1"],
  });
  assert.match(raw, /pull\/3654/);
  assert.match(raw, /@types\/node 22\.20\.1 -> 26\.1\.1/);
  assert.match(raw, /ci-shard 1/);
  assert.match(raw, /Dependabot proposal body:/);
});

function readLedgerObjects(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function migrationCaptureRecorder(events: string[], opts: { fail?: boolean } = {}) {
  const entries = new Map<string, Record<string, unknown>>();
  const calls: Array<{ id: string; raw: string; submissionKey: string }> = [];
  return {
    calls,
    capture(args: { id: string; raw: string; submissionKey: string }) {
      events.push("capture");
      calls.push(args);
      if (opts.fail) throw new Error("capture boom");
      const existing = entries.get(args.submissionKey);
      if (existing) return existing;
      const entry = {
        id: args.id,
        ts: "2026-09-07T00:00:00.000Z",
        raw: args.raw,
        attachments: [],
        origin: "repair#dep-review",
        status: "new",
        proposal_pr: null,
        submission_key: args.submissionKey,
      };
      entries.set(args.submissionKey, entry);
      return entry;
    },
  };
}

function mutationRecorder(
  events: string[],
  opts: { failComment?: boolean; failClose?: () => boolean } = {},
) {
  const comments: Array<{ prUrl: string; body: string }> = [];
  const closes: Array<{ prUrl: string; comment: string; deleteBranch: false }> = [];
  return {
    comments,
    closes,
    mutations: {
      comment(prUrl: string, body: string) {
        events.push("comment");
        comments.push({ prUrl, body });
        if (opts.failComment) throw new Error("comment boom");
      },
      close(prUrl: string, closeOpts: { comment: string; deleteBranch: false }) {
        events.push(`close:${closeOpts.deleteBranch}`);
        closes.push({ prUrl, comment: closeOpts.comment, deleteBranch: closeOpts.deleteBranch });
        if (opts.failClose?.()) throw new Error("close boom");
      },
    },
  };
}

async function driveMigrationDepReview(opts: {
  prNumber?: number;
  title?: string;
  body?: string;
  diff?: string;
  checks?: DepReviewCheck[];
  checkLifecycle?: boolean;
  events?: string[];
  capture?: ReturnType<typeof migrationCaptureRecorder>;
  mutations?: ReturnType<typeof mutationRecorder>;
}) {
  const { depReviewCommand } = await import("#src/run-task.js");
  const tmp = mkdtempSync(join(tmpdir(), "rmd-t2705-depreview-"));
  const ledgerPath = join(tmp, "state", "ledger.ndjson");
  const events = opts.events ?? [];
  const capture = opts.capture ?? migrationCaptureRecorder(events);
  const mutations = opts.mutations ?? mutationRecorder(events);
  const statusCalls: string[] = [];
  const statusPosts: Array<{ state: string; description?: string; reviewInputDigest?: string; reviewEngineRevision?: string }> = [];
  const armCalls: string[] = [];
  const printed: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
  let code: number;
  try {
    code = await depReviewCommand(String(opts.prNumber ?? 3654), ["--repo", "remudero"], {
      config: { root: tmp, ledger: ledgerPath } as never,
      gh: (args) => args[0] === "api" ? {
        state: "open", merged: false, head: { sha: "feedface1234" }, body: opts.body ??
          "Bumps [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/HEAD/types/node) from 22.20.1 to 26.4.0.",
      } : ({
        number: opts.prNumber ?? 3654,
        url: `https://github.com/craigoley/remudero/pull/${opts.prNumber ?? 3654}`,
        title: opts.title ?? "build(deps-dev): bump @types/node from 22.20.1 to 26.4.0",
        body:
          opts.body ??
          "Bumps [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/HEAD/types/node) from 22.20.1 to 26.4.0.",
        headRefOid: "feedface1234",
        author: { login: "app/dependabot" },
        statusCheckRollup: opts.checks ?? [{ name: "ci-shard 1", conclusion: "FAILURE" }],
      }),
      prDiff: () => opts.diff ?? PR81_DIFF,
      postStatus: (async (args: { state: string; description?: string; reviewInputDigest?: string; reviewEngineRevision?: string; fetchLifecycle?: () => { reviewInputDigest?: string } }) => {
        statusCalls.push("called");
        statusPosts.push(args);
        if (opts.checkLifecycle) {
          assert.equal(args.fetchLifecycle?.().reviewInputDigest, args.reviewInputDigest,
            "the live REST read and the decision use the same lane revision for this exact head and body");
        }
        return { posted: true };
      }) as never,
      arm: () => {
        armCalls.push("called");
        return "armed";
      },
      captureMigrationFeedback: capture.capture as never,
      prMutations: mutations.mutations,
      issues: { create: () => "https://github.com/craigoley/remudero/issues/999", ensureLabel: () => true } as never,
    });
  } finally {
    console.log = realLog;
  }
  return {
    code,
    events,
    capture,
    mutations,
    statusCalls,
    statusPosts,
    armCalls,
    printed,
    ledgerPath,
    ledger: readLedgerObjects(ledgerPath),
    tmp,
  };
}

test("W1-T9689 dep review selects current attempts without reviving superseded runs", async (t) => {
  const old = { name: "ci-gate", conclusion: "FAILURE", status: "COMPLETED",
    startedAt: "2026-10-15T10:00:00Z", completedAt: "2026-10-15T10:01:00Z", checkRunId: 101, workflowId: 5, workflowRunId: 10 };
  const newer = { ...old, conclusion: "SUCCESS", startedAt: "2026-10-15T11:00:00Z",
    completedAt: "2026-10-15T11:01:00Z", checkRunId: 102, workflowRunId: 11 };
  const cases = [
    { label: "newer same-producer success", checks: [old, newer] },
    { label: "late old-run rerun", checks: [newer, { ...old, checkRunId: 103,
      startedAt: "2026-10-15T12:00:00Z", completedAt: "2026-10-15T12:01:00Z" }] },
    { label: "equal-time numeric check ID", checks: [old, { ...old, checkRunId: 102, conclusion: "SUCCESS" }] },
    { label: "commit statuses", checks: [
      { context: "ci-gate", state: "FAILURE", startedAt: "2026-10-15T10:00:00Z" },
      { context: "ci-gate", state: "SUCCESS", startedAt: "2026-10-15T11:00:00Z" },
    ] },
  ];
  for (const row of cases) await t.test(row.label, async () => {
    const r = await driveMigrationDepReview({ title: PR80_FITTED_TITLE, body: PR80_BODY, diff: PR80_DIFF, checks: row.checks });
    try {
      assert.equal(r.code, 0, "the actual command must not revive a superseded red");
      assert.equal(r.armCalls.length, 1); assert.equal(r.statusPosts[0]?.state, "success");
      assert.equal(r.mutations.closes.length, 0, "ordinary minor/patch flow never closes the PR");
    } finally { rmSync(r.tmp, { recursive: true, force: true }); }
  });
});

test("W1-T9689 dep review holds current red pending and unread evidence", async (t) => {
  for (const item of [
    { label: "current red", checks: [{ name: "ci-gate", conclusion: "FAILURE" }], code: 1 },
    { label: "current pending", checks: [{ name: "ci-gate", status: "IN_PROGRESS" }], code: 1 },
    { label: "newer pending supersedes older green", checks: [
      { name: "ci-gate", conclusion: "SUCCESS", startedAt: "2026-10-15T10:00:00Z", checkRunId: 101, workflowId: 5, workflowRunId: 10 },
      { name: "ci-gate", status: "IN_PROGRESS", startedAt: "2026-10-15T11:00:00Z", checkRunId: 102, workflowId: 5, workflowRunId: 11 },
    ], code: 1 },
    { label: "unknown conclusion", checks: [{ name: "ci-gate", conclusion: "FUTURE_STATE" }], code: 1 },
    { label: "no check evidence", checks: [], code: 1 },
    { label: "lane-owned status exclusion", checks: [...GREEN_CHECKS, { context: "remudero-review", state: "FAILURE" }], code: 0 },
    { label: "real green control", checks: GREEN_CHECKS, code: 0 },
  ]) await t.test(item.label, async () => {
    const r = await driveMigrationDepReview({ title: PR80_FITTED_TITLE, body: PR80_BODY, diff: PR80_DIFF, checks: item.checks });
    try {
      assert.equal(r.code, item.code);
      assert.equal(r.statusPosts.length, item.code === 0 ? 1 : 0);
      assert.equal(r.armCalls.length, item.code === 0 ? 1 : 0);
      assert.equal(r.mutations.closes.length, 0);
    } finally { rmSync(r.tmp, { recursive: true, force: true }); }
  });
});

test("W1-T9689 the default dep review reader binds checks to the selected head", async (t) => {
  const sha = "a".repeat(40), url = "https://github.com/craigoley/remudero/pull/3654";
  const pull = { id: 7000, number: 3654, html_url: url, state: "open", merged: false, head: { sha },
    base: { repo: { id: 55, full_name: "craigoley/remudero" } }, body: PR80_BODY };
  const check = (id: number, run: number, conclusion: string, hour: string) => ({ id, name: "ci-gate", head_sha: sha,
    status: "completed", conclusion, external_id: `run:${run}:1:job:${id + 100}`, details_url: `https://github.com/craigoley/remudero/runs/${id}`,
    check_suite: { id: run + 490 }, app: { slug: "github-actions" }, started_at: `2026-10-15T${hour}:00:00Z`, completed_at: `2026-10-15T${hour}:01:00Z` });
  const green = check(102, 11, "success", "11"), oldLate = check(103, 10, "failure", "12");
  const runs = { total_count: 2, check_runs: [green, oldLate] };
  const statuses = { sha, total_count: 1, statuses: [{ id: 300, context: "coverage-ratchet", state: "success",
    created_at: "2026-10-15T11:00:00Z", updated_at: "2026-10-15T11:01:00Z" }] };
  const workflows = { total_count: 2, workflow_runs: [10, 11].map(id => ({ id, workflow_id: 5, check_suite_id: id + 490, head_sha: sha, run_attempt: 1 })) };
  const pagedChecks = Array.from({ length: 123 }, (_, index) => ({ ...check(1000 + index, 11, "success", "11"),
    name: index === 0 ? "ci-gate" : `check-${index}` }));
  const cases = [
    { label: "real async child, late older-run red, and commit status", code: 0 },
    { label: "real async child reads all 123 check runs", code: 0,
      checks: { total_count: 123, check_runs: pagedChecks.slice(0, 100) },
      checkPage2: { total_count: 123, check_runs: pagedChecks.slice(100) } },
    { label: "current red", code: 1, checks: { total_count: 1, check_runs: [{ ...green, conclusion: "failure" }] } },
    { label: "pending", code: 1, checks: { total_count: 1, check_runs: [{ ...green, status: "in_progress", conclusion: null }] } },
    { label: "newer pending beside older green", code: 1, checks: { total_count: 2, check_runs: [check(101, 10, "success", "10"), { ...green, status: "in_progress", conclusion: null }] } },
    { label: "transport outage", code: 1, exit: 1 },
    { label: "malformed JSON", code: 1, stdout: "not-json" },
    { label: "missing check corpus", code: 1, checks: {} },
    { label: "truncated check corpus", code: 1, checks: { ...runs, total_count: 101 } },
    { label: "wrong check head", code: 1, checks: { total_count: 1, check_runs: [{ ...green, head_sha: "b".repeat(40) }] } },
    { label: "missing check identity", code: 1, checks: { total_count: 1, check_runs: [{ ...green, id: undefined }] } },
    { label: "check-run URL is not workflow identity", code: 1, checks: { total_count: 1, check_runs: [{ ...green, external_id: undefined, check_suite: undefined }] } },
    { label: "unmapped real workflow", code: 1, workflows: { total_count: 0, workflow_runs: [] } },
    { label: "wrong workflow head", code: 1, workflows: { ...workflows, workflow_runs: workflows.workflow_runs.map(r => ({ ...r, head_sha: "b".repeat(40) })) } },
    { label: "truncated statuses", code: 1, statuses: { ...statuses, total_count: 2 } },
    { label: "current status red", code: 1, statuses: { ...statuses, statuses: [{ ...statuses.statuses[0], state: "failure" }] } },
    { label: "empty evidence", code: 1, checks: { total_count: 0, check_runs: [] }, statuses: { sha, total_count: 0, statuses: [] } },
    { label: "selected head changes during async read", code: 1, finalPull: { ...pull, head: { sha: "b".repeat(40) } } },
    { label: "numeric repository changes during async read", code: 1, finalPull: { ...pull, base: { repo: { id: 56, full_name: "craigoley/remudero" } } } },
    { label: "selected content changes during async read", code: 1, finalPull: { ...pull, body: "changed" } },
  ];
  for (const row of cases) await t.test(row.label, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rmd-dep-current-")), ledgerPath = join(tmp, "state", "ledger.ndjson");
    const shim = ghShim([
      { when: "pr view", stdout: JSON.stringify({ number: 3654, url, title: PR80_FITTED_TITLE, body: PR80_BODY, headRefOid: sha, isCrossRepository: false,
        author: DEPENDABOT_GRAPHQL_AUTHOR, statusCheckRollup: GREEN_CHECKS }) },
      { when: "/pulls/3654", stdout: JSON.stringify(pull) },
      ...(row.checkPage2 ? [{ when: "/check-runs?per_page=100&filter=all&page=2", stdout: JSON.stringify(row.checkPage2) }] : []),
      { when: "/check-runs", delaySeconds: 0.15, stdout: row.stdout ?? JSON.stringify(row.checks ?? runs), exit: row.exit },
      { when: "/status", stdout: JSON.stringify(row.statuses ?? statuses) },
      { when: "/actions/runs?", delaySeconds: 0.05, stdout: JSON.stringify(row.workflows ?? workflows) },
    ]);
    const savedPath = process.env.PATH, savedLog = console.log;
    let duringCheck = false, finalChanged = false, posted = 0, armed = 0;
    process.env.PATH = `${shim.dir}:${savedPath}`; console.log = () => undefined;
    const pulse = setInterval(() => {
      const events = shim.events();
      if (events.some(e => e.phase === "start" && e.args.some(a => a.includes("/check-runs")) && !events.some(end => end.id === e.id && end.phase === "end"))) duringCheck = true;
      if (row.finalPull && !finalChanged && events.some(e => e.phase === "start" && e.args.some(a => a.includes("/actions/runs?")))) {
        shim.addRoute({ when: "/pulls/3654", stdout: JSON.stringify(row.finalPull) }); finalChanged = true;
      }
    }, 5);
    try {
      const { depReviewCommand } = await import("#src/run-task.js");
      const code = await depReviewCommand("3654", ["--repo", "craigoley/remudero"], {
        config: { root: tmp, ledger: ledgerPath } as never, prDiff: () => PR80_DIFF,
        postStatus: (async () => { posted++; return { posted: true }; }) as never,
        arm: () => { armed++; return "armed"; },
        issues: { create: () => { assert.fail("no issue publication in a check-reader test"); }, ensureLabel: () => true } as never,
        captureMigrationFeedback: () => { assert.fail("no feedback publication for a confined patch"); },
        prMutations: { comment: () => { assert.fail("no comment"); }, close: () => { assert.fail("no closure"); } },
      });
      assert.equal(code, row.code);
      assert.equal(posted, row.code === 0 ? 1 : 0); assert.equal(armed, row.code === 0 ? 1 : 0);
      assert.ok(shim.calls().some(c => c.includes(`/commits/${sha}/check-runs?`) && c.includes("filter=all")), "actual head-bound all-attempt REST read");
      assert.ok(duringCheck, "the real default child is in flight while the event loop remains responsive");
      if (row.checkPage2) assert.ok(shim.calls().some(call => call.includes("filter=all&page=2")), "the default child requests the second exact-head page");
      if (row.code === 1) assert.ok(readLedgerObjects(ledgerPath).some(r => r.step === "dep-review.decided" && r.decision === "hold"));
    } finally {
      clearInterval(pulse); process.env.PATH = savedPath; console.log = savedLog;
      rmSync(tmp, { recursive: true, force: true }); rmSync(shim.dir, { recursive: true, force: true });
    }
  });
});

function selectedPaginationFixture() {
  const sha = "a".repeat(40), target = { number: 3654, url: "https://github.com/craigoley/remudero/pull/3654", headSha: sha, body: PR80_BODY };
  const pull = { id: 8, number: target.number, html_url: target.url, state: "open", merged: false,
    head: { sha }, base: { repo: { id: 55, full_name: "craigoley/remudero" } }, body: target.body };
  const checks: Record<string, unknown>[] = Array.from({ length: 123 }, (_, index) => ({ id: 10_000 + index,
    name: `check-${index}`, head_sha: sha, status: "completed", conclusion: "success", started_at: "2026-10-15T11:00:00Z" }));
  const statuses = Array.from({ length: 101 }, (_, index) => ({ id: 20_000 + index, context: `status-${index}`,
    state: "success", created_at: "2026-10-15T11:00:00Z" }));
  const workflows = Array.from({ length: 101 }, (_, index) => ({ id: 1000 + index, workflow_id: 8,
    check_suite_id: 2000 + index, head_sha: sha, run_attempt: 1 }));
  checks[122] = { ...checks[122], name: "page-two-required", app: { slug: "github-actions" }, check_suite: { id: 2100 } };
  const calls: string[] = [];
  const read = async (args: string[]) => {
    const path = args[1]; calls.push(path);
    if (path.includes("/pulls/")) return pull;
    const url = new URL(path, "https://api.github.com/");
    assert.equal(url.searchParams.get("per_page"), "100", "every population requests the same explicit page size");
    const page = Number(url.searchParams.get("page"));
    assert.ok(page > 0);
    const key = path.includes("/check-runs") ? "check_runs" : path.includes("/status") ? "statuses" : "workflow_runs";
    const population = key === "check_runs" ? checks : key === "statuses" ? statuses : workflows;
    if (key === "check_runs") assert.equal(url.searchParams.get("filter"), "all");
    if (key === "workflow_runs") assert.equal(url.searchParams.get("head_sha"), sha);
    return { total_count: population.length, [key]: population.slice((page - 1) * 100, page * 100), ...(key === "statuses" ? { sha } : {}) };
  };
  return { sha, target, pull, checks, statuses, workflows, calls, read };
}

test("selected dependency evidence paginates every population and retains a page-two red", async () => {
  const { readSelectedDepReviewChecks } = await import("#src/lib/dep-review.js");
  for (const conclusion of ["success", "failure"]) {
    const f = selectedPaginationFixture();
    f.checks[122].conclusion = conclusion;
    const result = await readSelectedDepReviewChecks("craigoley", "remudero", f.target, f.read);
    assert.equal(result.kind, "observed");
    assert.equal(result.checks.length, 224, "all 123 checks and 101 statuses survive the complete read");
    const last = result.checks.find(check => check.name === "page-two-required");
    assert.equal(last?.workflowRunId, 1100, "native producer identity can come from the last workflow page");
    assert.equal(last?.workflowId, 8);
    assert.equal(last?.conclusion, conclusion.toUpperCase());
    const decision = decideDepReview({ author: DEPENDABOT_GRAPHQL_AUTHOR, title: PR80_FITTED_TITLE, body: PR80_BODY,
      diff: PR80_DIFF, checks: result.checks });
    assert.equal(decision.decision, conclusion === "success" ? "arm" : "hold");
    assert.equal(f.calls.length, 8, "two PR identity reads and exactly two pages of each population");
  }
});

test("selected dependency pagination refuses incomplete changing overlapping and foreign pages", async (t) => {
  const { readSelectedDepReviewChecks } = await import("#src/lib/dep-review.js");
  for (const stage of ["check_runs", "statuses", "workflow_runs"]) {
    for (const defect of ["read failure", "short page", "empty page", "total drift", "duplicate", "foreign head", "null row", "invalid total"]) {
      await t.test(`${stage}: ${defect}`, async () => {
        const f = selectedPaginationFixture();
        const result = await readSelectedDepReviewChecks("craigoley", "remudero", f.target, async args => {
          const value = await f.read(args);
          const path = args[1], current = path.includes("/check-runs") ? "check_runs" : path.includes("/status") ? "statuses" : "workflow_runs";
          if (current !== stage || !path.includes("page=2")) return value;
          if (defect === "read failure") throw new Error("fixture read unavailable");
          const body = value as Record<string, unknown>, page = body[stage] as Array<Record<string, unknown>>;
          if (defect === "short page") page.pop();
          if (defect === "empty page") body[stage] = [];
          if (defect === "total drift") body.total_count = Number(body.total_count) + 1;
          if (defect === "duplicate") page[0] = { ...page[0], id: stage === "check_runs" ? 10_000 : stage === "statuses" ? 20_000 : 1000 };
          if (defect === "foreign head") {
            if (stage === "statuses") body.sha = "b".repeat(40);
            else page[0] = { ...page[0], head_sha: "b".repeat(40) };
          }
          if (defect === "null row") body[stage] = page.map((row, index) => index === 0 ? null : row);
          if (defect === "invalid total") body.total_count = -1;
          return body;
        });
        assert.equal(result.kind, "unknown");
        assert.ok(f.calls.length <= 7, "a failed population stops before final selected-PR confirmation");
      });
    }
  }
});

test("selected dependency pagination keeps zero and exact-page populations single-read", async () => {
  const { readSelectedDepReviewChecks } = await import("#src/lib/dep-review.js");
  for (const count of [0, 100]) {
    const f = selectedPaginationFixture();
    f.checks.length = count; f.statuses.length = count; f.workflows.length = count;
    const result = await readSelectedDepReviewChecks("craigoley", "remudero", f.target, f.read);
    assert.equal(result.kind, "observed");
    assert.equal(f.calls.length, 5, "zero and complete first pages never request page two");
  }
});

test("W1-T9689 selected evidence retains snapshots and explicit unknown shape outcomes", async (t) => {
  const { readSelectedDepReviewChecks } = await import("#src/lib/dep-review.js");
  const sha = "a".repeat(40), target = { number: 3654, url: "https://github.com/craigoley/remudero/pull/3654", headSha: sha, body: "body" };
  const pull = { id: 8, number: 3654, html_url: target.url, state: "open", merged: false, head: { sha },
    base: { repo: { id: 55, full_name: "craigoley/remudero" } }, body: "body" };
  const check = { id: 100, name: "external scan", head_sha: sha, status: "completed", conclusion: "success", started_at: "2026-10-15T11:00:00Z" };
  const checks = { total_count: 1, check_runs: [check] }, statuses = { sha, total_count: 0, statuses: [] };
  const workflow = { id: 10, workflow_id: 5, check_suite_id: 30, head_sha: sha, run_attempt: 1 };
  const cases = [
    { label: "selected input snapshot", expected: "observed", mutate: true },
    { label: "invalid selected identity", expected: "unknown", target: { ...target, number: 0 }, noRead: true },
    { label: "invalid selected SHA", expected: "unknown", target: { ...target, headSha: "not-a-sha" }, noRead: true },
    { label: "wrong selected repository URL", expected: "unknown", target: { ...target, url: "https://github.com/another/repo/pull/3654" }, noRead: true },
    { label: "unread selected pull", expected: "unknown", pull: null },
    { label: "closed selected pull", expected: "unknown", pull: { ...pull, state: "closed" } },
    { label: "duplicate check identities", expected: "unknown", checks: { total_count: 2, check_runs: [check, check] } },
    { label: "null check row", expected: "unknown", checks: { total_count: 1, check_runs: [null] } },
    { label: "unread statuses", expected: "unknown", statuses: null },
    { label: "wrong status head", expected: "unknown", statuses: { ...statuses, sha: "b".repeat(40) } },
    { label: "unread workflow listing", expected: "unknown", workflows: null },
    { label: "truncated workflows", expected: "unknown", workflows: { total_count: 1, workflow_runs: [] } },
    { label: "invalid workflow identity", expected: "unknown", workflows: { total_count: 1, workflow_runs: [{ ...workflow, workflow_id: 0 }] } },
    { label: "ambiguous check suite", expected: "unknown", checks: { total_count: 1, check_runs: [{ ...check, check_suite: { id: 30 } }] },
      workflows: { total_count: 2, workflow_runs: [workflow, { ...workflow, id: 11 }] } },
    { label: "native run identity contradicts check suite", expected: "unknown", checks: { total_count: 1, check_runs: [{ ...check, check_suite: { id: 31 },
      app: { slug: "github-actions" }, details_url: "https://github.com/craigoley/remudero/actions/runs/10/job/1" }] },
      workflows: { total_count: 2, workflow_runs: [workflow, { ...workflow, id: 11, check_suite_id: 31 }] } },
    { label: "native Actions check suite supplies real identity", expected: "observed", checks: { total_count: 1, check_runs: [{ ...check, check_suite: { id: 30 }, app: { slug: "github-actions" } }] },
      workflows: { total_count: 1, workflow_runs: [workflow] } },
    { label: "mapper cannot read malformed details URL", expected: "unknown", checks: { total_count: 1, check_runs: [{ ...check, details_url: 12 }] },
      workflows: { total_count: 1, workflow_runs: [workflow] } },
  ];
  for (const row of cases) await t.test(row.label, async () => {
    const selected = { ...(row.target ?? target) }; let reads = 0;
    const result = await readSelectedDepReviewChecks("craigoley", "remudero", selected, async args => {
      reads++;
      if (row.mutate) selected.headSha = "b".repeat(40);
      if (args[1].includes("/pulls/")) return "pull" in row ? row.pull : pull;
      if (args[1].includes("/check-runs")) return row.checks ?? checks;
      if (args[1].includes("/status")) return "statuses" in row ? row.statuses : statuses;
      assert.ok(args[1].includes("head_sha=" + sha));
      return "workflows" in row ? row.workflows : { total_count: 0, workflow_runs: [] };
    });
    assert.equal(result.kind, row.expected);
    if (row.noRead) assert.equal(reads, 0, "invalid identity cannot issue an API read");
    if (result.kind === "unknown") assert.ok(result.reason.length > 0);
    if (row.label === "native Actions check suite supplies real identity" && result.kind === "observed") {
      assert.equal(result.checks[0].workflowRunId, 10); assert.equal(result.checks[0].workflowId, 5);
    }
  });
});

test("W1-T9798 a posted check is read by its posting run, not the suite GitHub files it under", async () => {
  // PR11968 at f102d2d75: light-gates posted 16 checks as run:38722031956:1:job:116378673939, and GitHub
  // filed every one under check suite 104930348981, which belongs to run 38722026716 (security-policy-producer).
  const { readSelectedDepReviewChecks } = await import("#src/lib/dep-review.js");
  const sha = "f102d2d7503c18b8e77cd5f28be32e78a32a156c", target = { number: 11968, url: "https://github.com/craigoley/remudero/pull/11968", headSha: sha, body: "b" };
  const pull = { id: 8, number: 11968, html_url: target.url, state: "open", merged: false, head: { sha },
    base: { repo: { id: 55, full_name: "craigoley/remudero" } }, body: "b" };
  const native = { id: 116378655571, name: "security-policy-producer", head_sha: sha, status: "completed", conclusion: "success",
    started_at: "2026-10-15T10:41:18Z", app: { slug: "github-actions" }, check_suite: { id: 104930348981 },
    details_url: "https://github.com/craigoley/remudero/actions/runs/38722026716/job/116378655571" };
  const posted = { id: 116381193628, name: "rule-checks", head_sha: sha, status: "completed", conclusion: "success",
    started_at: "2026-10-15T10:47:45Z", app: { slug: "github-actions" }, check_suite: { id: 104930348981 },
    external_id: "run:38722031956:1:job:116378673939", details_url: "https://github.com/craigoley/remudero/runs/116381193628" };
  const producer = { id: 38722026716, workflow_id: 7, check_suite_id: 104930348981, head_sha: sha, run_attempt: 1 };
  const ci = { id: 38722031956, workflow_id: 8, check_suite_id: 104930364246, head_sha: sha, run_attempt: 1 };
  const read = (workflowRuns: unknown[]) => readSelectedDepReviewChecks("craigoley", "remudero", { ...target }, async (args) =>
    args[1].includes("/pulls/") ? pull
      : args[1].includes("/check-runs") ? { total_count: 2, check_runs: [native, posted] }
        : args[1].includes("/status") ? { sha, total_count: 0, statuses: [] }
          : { total_count: workflowRuns.length, workflow_runs: workflowRuns });
  const observed = await read([producer, ci]);
  assert.equal(observed.kind, "observed", "the real PR11968 shape is readable evidence");
  if (observed.kind === "observed") {
    assert.deepEqual(observed.checks.map((c) => [c.name, c.workflowRunId, c.workflowId]),
      [["security-policy-producer", 38722026716, 7], ["rule-checks", 38722031956, 8]], "each check keeps its own producer run");
  }
  assert.deepEqual(await read([producer]), { kind: "unknown", reason: "workflow_identity_unresolved" },
    "a posting run absent from this head's workflow runs is still unresolved");
});

test("depReviewCommand posts verified pin-only status with a lane-specific decision revision", async () => {
  const r = await driveMigrationDepReview({
    prNumber: 8020,
    title: "chore(deps): bump OSV scanner action pin",
    body: OSV_SCANNER_PIN_BODY,
    diff: OSV_SCANNER_PIN_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.code, 0);
  assert.deepEqual(r.statusCalls, ["called"]);
  assert.deepEqual(r.armCalls, ["called"]);
  assert.match(r.printed.join("\n"), /pin-only GitHub Actions SHA refresh/);
  const digest = reviewInputDigest("feedface1234", OSV_SCANNER_PIN_BODY, DEP_REVIEW_ENGINE_REVISION);
  const statusPost = r.statusPosts[0];
  assert.equal(statusPost?.state, "success");
  assert.equal(statusPost?.description, "remudero-review: PASS — pin-only action SHA refresh, confined + gates green");
  assert.equal(statusPost?.reviewInputDigest, digest);
  assert.equal(statusPost?.reviewEngineRevision, DEP_REVIEW_ENGINE_REVISION);
  const posted = r.ledger.find((line) => line.step === "review.posted");
  assert.equal(posted?.review_engine_revision, DEP_REVIEW_ENGINE_REVISION);
  assert.equal(posted?.review_input_digest, digest);
  rmSync(r.tmp, { recursive: true, force: true });
});

test("depReviewCommand compares its guarded status with a live digest from the same dependency-review revision", async () => {
  for (const [body, state] of [
    [OSV_SCANNER_PIN_BODY, "success"],
    [OSV_SCANNER_PIN_BODY.replace(OSV_PIN_NEW_SHA, OSV_PIN_OLD_SHA), "failure"],
  ] as const) {
    const r = await driveMigrationDepReview({
      prNumber: 8020,
      title: "chore(deps): bump OSV scanner action pin",
      body,
      diff: OSV_SCANNER_PIN_DIFF,
      checks: GREEN_CHECKS,
      checkLifecycle: true,
    });
    assert.deepEqual(r.statusCalls, ["called"]);
    assert.equal(r.statusPosts[0]?.state, state);
    rmSync(r.tmp, { recursive: true, force: true });
  }
});

test("depReviewCommand migrate: capture completes before exact Dependabot ignore and close, with no status or arm", async () => {
  const r = await driveMigrationDepReview({});
  assert.equal(r.code, 0);
  assert.deepEqual(r.events, ["capture", "comment", "close:false"]);
  assert.deepEqual(r.mutations.comments, [
    { prUrl: "https://github.com/craigoley/remudero/pull/3654", body: DEPENDABOT_IGNORE_MAJOR_COMMAND },
  ]);
  assert.equal(r.mutations.closes[0].deleteBranch, false);
  assert.deepEqual(r.statusCalls, []);
  assert.deepEqual(r.armCalls, []);
  assert.equal(r.ledger.some((l) => l.step === "review.posted"), false);
  assert.equal(r.ledger.some((l) => String(l.step).startsWith("automerge.")), false);
  assert.equal(r.ledger.some((l) => l.step === "dep-review.migrate.completed"), true);
  rmSync(r.tmp, { recursive: true, force: true });
});

test("depReviewCommand migrate: capture failure leaves the PR open with no outward mutation", async () => {
  const events: string[] = [];
  const r = await driveMigrationDepReview({
    events,
    capture: migrationCaptureRecorder(events, { fail: true }),
    mutations: mutationRecorder(events),
  });
  assert.equal(r.code, 1);
  assert.deepEqual(r.events, ["capture"]);
  assert.deepEqual(r.mutations.comments, []);
  assert.deepEqual(r.mutations.closes, []);
  assert.equal(r.ledger.some((l) => l.step === "dep-review.migrate.capture_failed"), true);
  assert.equal(r.ledger.some((l) => l.step === "dep-review.migrate.completed"), false);
  rmSync(r.tmp, { recursive: true, force: true });
});

test("depReviewCommand migrate: repeated target-major proposals reuse one feedback key while both PR observations are ledgered", async () => {
  const events: string[] = [];
  const capture = migrationCaptureRecorder(events);
  const mutations = mutationRecorder(events);
  const first = await driveMigrationDepReview({ prNumber: 81, title: PR81_TITLE, body: PR81_BODY, events, capture, mutations });
  const second = await driveMigrationDepReview({ prNumber: 3654, events, capture, mutations });
  const capturedIds = [...first.ledger, ...second.ledger]
    .filter((l) => l.step === "dep-review.migrate.feedback_captured")
    .map((l) => [l.pr_url, l.feedback_id, l.submission_key]);
  assert.deepEqual(
    capturedIds.map((r) => r[0]),
    ["https://github.com/craigoley/remudero/pull/81", "https://github.com/craigoley/remudero/pull/3654"],
  );
  assert.equal(capturedIds[0][1], capturedIds[1][1]);
  assert.equal(capturedIds[0][2], capturedIds[1][2]);
  assert.equal(capture.calls.length, 2, "both PR observations are submitted to the capture seam");
  assert.equal(new Set(capture.calls.map((c) => c.submissionKey)).size, 1, "but they share one durable key");
  rmSync(first.tmp, { recursive: true, force: true });
  rmSync(second.tmp, { recursive: true, force: true });
});

test("depReviewCommand migrate: failed comment or close is ledgered incomplete and a later pass retries", async () => {
  const commentEvents: string[] = [];
  const commentFailure = await driveMigrationDepReview({
    events: commentEvents,
    capture: migrationCaptureRecorder(commentEvents),
    mutations: mutationRecorder(commentEvents, { failComment: true }),
  });
  assert.equal(commentFailure.code, 1);
  assert.deepEqual(commentFailure.events, ["capture", "comment"]);
  assert.equal(commentFailure.ledger.some((l) => l.step === "dep-review.migrate.incomplete" && l.action === "comment"), true);
  assert.equal(commentFailure.ledger.some((l) => l.step === "dep-review.migrate.completed"), false);

  const closeEvents: string[] = [];
  let closeAttempts = 0;
  const capture = migrationCaptureRecorder(closeEvents);
  const mutations = mutationRecorder(closeEvents, {
    failClose: () => ++closeAttempts === 1,
  });
  const first = await driveMigrationDepReview({ events: closeEvents, capture, mutations });
  const second = await driveMigrationDepReview({ events: closeEvents, capture, mutations });
  assert.equal(first.code, 1);
  assert.equal(second.code, 0);
  assert.equal(first.ledger.some((l) => l.step === "dep-review.migrate.incomplete" && l.action === "close"), true);
  assert.equal(first.ledger.some((l) => l.step === "dep-review.migrate.completed"), false);
  assert.equal(second.ledger.some((l) => l.step === "dep-review.migrate.completed"), true);
  assert.deepEqual(closeEvents, ["capture", "comment", "close:false", "capture", "comment", "close:false"]);
  rmSync(commentFailure.tmp, { recursive: true, force: true });
  rmSync(first.tmp, { recursive: true, force: true });
  rmSync(second.tmp, { recursive: true, force: true });
});

// ── W1-T2705: the conventional-prefix strip, both arms ───────────────────────────────────────────

/*
 * negative-reachability-ratchet counted CONVENTIONAL_TITLE_PREFIX_RE as a fixture-less surface:
 * every fixture fed it a title that HAS a conventional prefix, so the non-matching arm — where the
 * replace is a no-op and the line must survive verbatim — was never driven. That arm is not an
 * error path, which is exactly why it was easy to leave untested: it is the case where the regex
 * does nothing and the caller must still work.
 */

test("W1-T2705: a Dependabot line with a conventional-commit prefix has it stripped before parsing", () => {
  const facts = parseDependabotBumpFacts("chore(deps): Bumps `left-pad` from 1.0.0 to 2.0.0", "");
  assert.equal(facts.length, 1, "the prefix must not prevent the bump from parsing");
  assert.equal(facts[0].dependency, "left-pad");
  assert.equal(facts[0].level, "major");
});

test("W1-T2705: a line with NO conventional prefix is left verbatim — the strip is a no-op, not a consumer", () => {
  // The negative arm. If the regex ever over-matched, this line would lose its leading word and
  // parse to nothing; asserting the SAME fact both ways is what makes that visible.
  const facts = parseDependabotBumpFacts("Bumps `left-pad` from 1.0.0 to 2.0.0", "");
  assert.equal(facts.length, 1, "an unprefixed line must parse exactly as the prefixed one does");
  assert.equal(facts[0].dependency, "left-pad");
  assert.equal(facts[0].level, "major");
});

test("W1-T2705: prose that merely contains a colon is not mistaken for a prefix", () => {
  // `note: ` looks prefix-shaped, and stripping it is correct; what must NOT happen is a colon
  // deeper in the line being treated as one, which would eat the dependency name.
  const facts = parseDependabotBumpFacts("Bumps `scope:pkg` from 1.0.0 to 2.0.0", "");
  assert.equal(facts.length, 1);
  assert.equal(facts[0].dependency, "scope:pkg", "a colon inside the name must survive the strip");
});

test("W1-T2705: CONVENTIONAL_TITLE_PREFIX_RE matches a prefix and does NOT match an unprefixed line", () => {
  // The surface driven directly, both arms. A caller-only test cannot show where the pattern stops.
  assert.equal(CONVENTIONAL_TITLE_PREFIX_RE.test("chore(deps): Bumps `x` from 1 to 2"), true);
  assert.equal(CONVENTIONAL_TITLE_PREFIX_RE.test("feat!: something"), true);
  assert.equal(CONVENTIONAL_TITLE_PREFIX_RE.test("Bumps `x` from 1.0.0 to 2.0.0"), false, "no prefix, no match");
  assert.equal(CONVENTIONAL_TITLE_PREFIX_RE.test("Updates `x` from 1.0.0 to 2.0.0"), false);
});

// ── W1-T3244: the lane must not wait for the status it is the only publisher of ──────────────
//
// OBSERVED LIVE on #4812, 2026-09-09. An operator ran the shared TASK-ACCEPTANCE verb (`rmd
// review`) on a Dependabot PR. It fail-closed CORRECTLY — a bot body has no `## Acceptance` block —
// and posted `remudero-review=failure`. `rmd dep-review 4812` then answered
// `hold: required check(s) not green: remudero-review`.
//
// This module's header states its own write paths: "(a) the `remudero-review` commit status and
// (b) durable migration feedback for majors", and `arm` is "post remudero-review=success and arm
// auto-merge". So the one status the lane exists to publish was also a status that, once red, made
// the lane refuse to publish it. A closed loop with no exit inside the lane — escapable only by
// `@dependabot recreate` or an admin merge, and editing the bot's branch is forbidden by the
// lane's own migration policy.

test("W1-T3244: a red remudero-review does not hold the lane", () => {
  const withOwnStatusRed: DepReviewCheck[] = [...GREEN_CHECKS, { context: "remudero-review", state: "FAILURE" }];

  assert.deepEqual(redChecks(withOwnStatusRed), [], "the lane's own status is not a check it waits for");

  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: PR80_TITLE,
    body: PR80_BODY,
    diff: PR80_DIFF,
    checks: withOwnStatusRed,
  });
  assert.equal(r.decision, "arm", "an otherwise-green minor/patch bump must still arm");
  assert.deepEqual(r.redChecks, []);
});

test("W1-T3244: any other red check still holds the lane", () => {
  // ONE NAME, NOT A RELAXATION. Widening this into "ignore red checks" would arm auto-merge over a
  // genuinely broken bump — worse than the deadlock it fixes.
  for (const red of ["ci", "ci-gate", "Review", "scan-pr"]) {
    const checks: DepReviewCheck[] = [...GREEN_CHECKS.filter((c) => c.name !== red), { name: red, conclusion: "FAILURE" }];
    assert.deepEqual(redChecks(checks), [red], `${red} must still count as red`);
    const r = decideDepReview({
      author: DEPENDABOT_GRAPHQL_AUTHOR,
      title: PR80_TITLE,
      body: PR80_BODY,
      diff: PR80_DIFF,
      checks,
    });
    assert.equal(r.decision, "hold", `${red} red must still hold`);
    assert.match(r.reason, new RegExp(`required check\\(s\\) not green: ${red}`));
  }

  // ...and a red sibling ALONGSIDE the lane's own red status still holds, on the sibling alone —
  // so the exclusion cannot be used to smuggle a real failure through.
  const both: DepReviewCheck[] = [
    ...GREEN_CHECKS.filter((c) => c.name !== "ci"),
    { name: "ci", conclusion: "FAILURE" },
    { context: "remudero-review", state: "FAILURE" },
  ];
  assert.deepEqual(redChecks(both), ["ci"]);
  assert.equal(decideDepReview({ author: DEPENDABOT_GRAPHQL_AUTHOR, title: PR80_TITLE, body: PR80_BODY, diff: PR80_DIFF, checks: both }).decision, "hold");
});

test("W1-T3244: an absent status arms unchanged", () => {
  // Absent and red are different, and absent is the ordinary case — the state this module's header
  // says every Dependabot PR used to sit in. It armed then and must arm identically now, so this
  // fix cannot be mistaken for a behaviour change on the healthy path.
  const r = decideDepReview({
    author: DEPENDABOT_GRAPHQL_AUTHOR,
    title: PR80_TITLE,
    body: PR80_BODY,
    diff: PR80_DIFF,
    checks: GREEN_CHECKS,
  });
  assert.equal(r.decision, "arm");
  assert.deepEqual(r.redChecks, []);
  // A SUCCESS posting is likewise not red and changes nothing.
  assert.equal(
    decideDepReview({
      author: DEPENDABOT_GRAPHQL_AUTHOR,
      title: PR80_TITLE,
      body: PR80_BODY,
      diff: PR80_DIFF,
      checks: [...GREEN_CHECKS, { context: "remudero-review", state: "SUCCESS" }],
    }).decision,
    "arm",
  );
});

test("W1-T12369: depReviewCommand writes the accepted test pin file into its decision row", async () => {
  const oldSha = "9b3254085494b55a0f7c4c2b3d2d52cc712ce370", newSha = "33d7b85da1a04171e211befe2c739303b9a4c066";
  const pin = (sha: string) => `  assert.equal(upload.uses, "github/codeql-action/upload-sarif@${sha}");`;
  const diff = `diff --git a/.github/workflows/semgrep.yml b/.github/workflows/semgrep.yml
--- a/.github/workflows/semgrep.yml
+++ b/.github/workflows/semgrep.yml
@@ -120,1 +120,1 @@
-        uses: github/codeql-action/upload-sarif@${oldSha} # v4.39.1
+        uses: github/codeql-action/upload-sarif@${newSha} # v4.39.3
diff --git a/test/semgrep-native-install.test.ts b/test/semgrep-native-install.test.ts
--- a/test/semgrep-native-install.test.ts
+++ b/test/semgrep-native-install.test.ts
@@ -138,1 +138,1 @@
-${pin(oldSha)}
+${pin(newSha)}
`;
  const r = await driveMigrationDepReview({
    prNumber: 17928,
    title: "chore(deps): bump the actions-minor-and-patch group with 3 updates",
    body: "Updates `github/codeql-action/upload-sarif` from 4.39.1 to 4.39.3",
    diff,
    checks: GREEN_CHECKS,
  });
  try {
    assert.equal(r.code, 0);
    assert.deepEqual(r.statusCalls, ["called"]);
    assert.deepEqual(r.armCalls, ["called"]);
    const row = r.ledger.find((line) => line.step === "dep-review.decided");
    assert.equal(row?.decision, "arm");
    assert.deepEqual(row?.offendingFiles, []);
    assert.deepEqual(row?.acceptedPinFiles, [{
      file: "test/semgrep-native-install.test.ts",
      pins: [{ dependency: "github/codeql-action/upload-sarif", from: oldSha, to: newSha }],
    }]);
    assert.match(String(row?.reason), /test pin edit accepted: test\/semgrep-native-install\.test\.ts/);
  } finally {
    rmSync(r.tmp, { recursive: true, force: true });
  }
  // The same bump with one extra, non-pin edit in the test file is refused, arms nothing, and the
  // ledgered row names no accepted file.
  const refused = await driveMigrationDepReview({
    prNumber: 17928,
    title: "chore(deps): bump the actions-minor-and-patch group with 3 updates",
    body: "Updates `github/codeql-action/upload-sarif` from 4.39.1 to 4.39.3",
    diff: diff.replace(`+${pin(newSha)}\n`, `+${pin(newSha)} // moved\n`),
    checks: GREEN_CHECKS,
  });
  try {
    assert.deepEqual(refused.armCalls, []);
    assert.deepEqual(refused.statusCalls, []);
    const row = refused.ledger.find((line) => line.step === "dep-review.decided");
    assert.equal(row?.decision, "refuse");
    assert.deepEqual(row?.offendingFiles, ["test/semgrep-native-install.test.ts"]);
    assert.equal(row?.acceptedPinFiles, undefined);
  } finally {
    rmSync(refused.tmp, { recursive: true, force: true });
  }
});
