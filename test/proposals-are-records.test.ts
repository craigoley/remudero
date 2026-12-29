import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProposalRecords, proposalParityViolations, ProposalRecordError, PROPOSAL_STATUSES, retroProposalParityRefusal, touchedProposalIds } from "#src/lib/plan-proposals.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { lintPlanCommand } from "../src/run-task.js";

function fixture(): { root: string; proposals: string; dispose: () => void } {
  const root = mkdtempSync(join(tmpdir(), "rmd-proposals-"));
  const proposals = join(root, "plan", "proposals.d");
  mkdirSync(proposals, { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  return { root, proposals, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

function record(id = "P1", status = "open", falsifier = "grep: test in test/proposals-are-records.test.ts"): string {
  return `id: ${id}\ntitle: Example proposal\nstatus: ${status}\nfalsifier: '${falsifier}'\nrank: 2\nsource: retro\n`;
}

function commitProposal(repo: GitRepo, bulletStatus: string, recordStatus: string): void {
  const proposals = join(repo.dir, "plan", "proposals.d");
  mkdirSync(proposals, { recursive: true });
  writeFileSync(join(proposals, "P1-example.yaml"), record("P1", recordStatus));
  writeFileSync(join(repo.dir, "MASTER-PLAN.md"), `- **P1** \`${bulletStatus}\` → plan/proposals.d/P1-example.yaml\n`);
  repo.git("add", "MASTER-PLAN.md", "plan/proposals.d");
  repo.git("commit", "-m", "Update proposal");
}

test("W1-T19049 criterion 1: a retro diff with a status-drifted touched proposal returns a refusal", (t) => {
  const repo = gitRepo({ scope: t });
  const base = repo.git("rev-parse", "HEAD");
  commitProposal(repo, "adopted", "open");
  // An uncommitted correction must not mask the discrepancy in the tree being published.
  writeFileSync(join(repo.dir, "plan", "proposals.d", "P1-example.yaml"), record("P1", "adopted"));
  assert.deepEqual(retroProposalParityRefusal(repo.dir, base), [
    "P1: MASTER-PLAN.md status 'adopted' differs from record status 'open'",
  ]);
});

test("W1-T19049 criterion 2: a consistent retro diff returns no refusal", (t) => {
  const repo = gitRepo({ scope: t });
  const base = repo.git("rev-parse", "HEAD");
  commitProposal(repo, "adopted", "adopted");
  assert.equal(retroProposalParityRefusal(repo.dir, base), undefined);
});

test("W1-T19049 criterion 3: a retro diff touching neither plan file is not refused", (t) => {
  const repo = gitRepo({ scope: t });
  commitProposal(repo, "adopted", "open");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "README.md"), "Retro note\n");
  repo.git("add", "README.md");
  repo.git("commit", "-m", "Update README");
  assert.equal(retroProposalParityRefusal(repo.dir, base), undefined);
});

test("W1-T19049 criterion 4: an unreadable diff base returns a refusal reason", (t) => {
  const repo = gitRepo({ scope: t });
  assert.match(retroProposalParityRefusal(repo.dir, "missing-base")?.[0] ?? "",
    /Cannot check committed proposal parity against missing-base:.*git -C/);
});

async function lint(root: string): Promise<{ code: number; errors: string }> {
  const errors: string[] = [];
  const previous = { error: console.error, log: console.log };
  console.error = (message: string) => errors.push(message);
  console.log = () => {};
  try {
    return {
      code: await lintPlanCommand(["--plan", join(root, "plan", "tasks.yaml")], { repoRoot: root, offline: true }),
      errors: errors.join("\n"),
    };
  } finally {
    console.error = previous.error;
    console.log = previous.log;
  }
}

test("W1-T4047: a well-formed proposal record loads with its status and falsifier", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1.yaml"), record());
    assert.deepEqual(loadProposalRecords(f.proposals), [{
      id: "P1", title: "Example proposal", status: "open",
      falsifier: "grep: test in test/proposals-are-records.test.ts", rank: 2, source: "retro",
    }]);
  } finally {
    f.dispose();
  }
});

test("W1-T4047: a prose falsifier is refused", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1.yaml"), record("P1", "open", "the existing suite passes"));
    assert.throws(() => loadProposalRecords(f.proposals), ProposalRecordError);
  } finally {
    f.dispose();
  }
});

test("W1-T4047: a dialect label still needs a parseable executable proof", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1.yaml"), record("P1", "open", "grep: missing path"));
    assert.throws(() => loadProposalRecords(f.proposals), /falsifier/);
    writeFileSync(join(f.proposals, "P1.yaml"), record("P1", "open", "demonstration: inspect manually"));
    assert.throws(() => loadProposalRecords(f.proposals), /falsifier/);
  } finally {
    f.dispose();
  }
});

test("W1-T4047: an unknown status or a duplicate id is refused", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1.yaml"), record("P1", "unknown"));
    assert.throws(() => loadProposalRecords(f.proposals), /status/);
    writeFileSync(join(f.proposals, "P1.yaml"), record());
    writeFileSync(join(f.proposals, "copy.yaml"), record());
    assert.throws(() => loadProposalRecords(f.proposals), /duplicate proposal id/);
  } finally {
    f.dispose();
  }
});

test("W1-T4047: lint-plan reports a malformed proposal", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1.yaml"), record("P1", "unknown"));
    const result = await lint(f.root);
    assert.equal(result.code, 1);
    assert.match(result.errors, /plan\/proposals\.d.*status/);
  } finally {
    f.dispose();
  }
});

test("W1-T4047: an absent proposals directory is not a violation", async () => {
  const f = fixture();
  try {
    rmSync(f.proposals, { recursive: true });
    assert.deepEqual(loadProposalRecords(f.proposals), []);
    const result = await lint(f.root);
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.errors, /plan\/proposals\.d/);
  } finally {
    f.dispose();
  }
});

test("W1-T4047: a blank field, unparseable YAML, a non-mapping, or a bad rank is refused", () => {
  const f = fixture();
  const file = join(f.proposals, "P1.yaml");
  try {
    writeFileSync(file, record().replace("title: Example proposal", "title: '  '"));
    assert.throws(() => loadProposalRecords(f.proposals), /title must be a non-empty string/);
    writeFileSync(file, "id: [unclosed\n");
    assert.throws(() => loadProposalRecords(f.proposals), /cannot read or parse proposal/);
    writeFileSync(file, "- id: P1\n");
    assert.throws(() => loadProposalRecords(f.proposals), /proposal must be a mapping/);
    writeFileSync(file, record().replace("rank: 2", "rank: 0"));
    assert.throws(() => loadProposalRecords(f.proposals), /rank must be a positive integer/);
  } finally {
    f.dispose();
  }
});

test("W1-T19048 criterion 1: touchedProposalIds names only the ids a diff adds or changes", () => {
  const diff = [
    "diff --git a/MASTER-PLAN.md b/MASTER-PLAN.md",
    "--- a/MASTER-PLAN.md", "+++ b/MASTER-PLAN.md", "@@ -1,3 +1,4 @@",
    " - **P1** `open` — unchanged",
    "-- **P2** `open` — old status", "+- **P2** `adopted` — changed status",
    "+- **P3** `open` — added", "+- **P3** `open` — same id again",
    "-- **P4** `open` — removed", "+See **P5** in the discussion",
    "diff --git a/notes.md b/notes.md", "--- a/notes.md", "+++ b/notes.md",
    "@@ -0,0 +1 @@", "+- **P6** `open` — unrelated file",
    "diff --git a/plan/proposals.d/P7-example.yaml b/plan/proposals.d/P7-example.yaml",
    "--- a/plan/proposals.d/P7-example.yaml", "+++ b/plan/proposals.d/P7-example.yaml",
    "@@ -1,2 +1,2 @@", " id: P7", "-status: open", "+status: adopted",
    "diff --git a/plan/proposals.d/P8-new.yaml b/plan/proposals.d/P8-new.yaml",
    "new file mode 100644", "--- /dev/null", "+++ b/plan/proposals.d/P8-new.yaml",
    "@@ -0,0 +1 @@", "+id: P8",
    "diff --git a/plan/proposals.d/README.md b/plan/proposals.d/README.md",
    "--- a/plan/proposals.d/README.md", "+++ b/plan/proposals.d/README.md",
    "@@ -0,0 +1 @@", "+- **P9** `open` — not a record",
    "diff --git a/plan/proposals.d/P10-old.yaml b/plan/proposals.d/P10-renamed.yaml",
    "similarity index 100%", "rename from plan/proposals.d/P10-old.yaml", "rename to plan/proposals.d/P10-renamed.yaml",
  ].join("\n");
  assert.deepEqual(touchedProposalIds(diff), new Set(["P2", "P3", "P7", "P8", "P10"]));
  assert.deepEqual(touchedProposalIds(diff.replaceAll("\n", "\r\n")), new Set(["P2", "P3", "P7", "P8", "P10"]));
  assert.deepEqual(touchedProposalIds(""), new Set());
});

test("W1-T19048 criterion 2: a touched proposal whose bullet status disagrees with its record is reported", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1-example.yaml"), record());
    const records = loadProposalRecords(f.proposals);
    for (const status of PROPOSAL_STATUSES) {
      const bullet = `- **P1** \`${status}\` — Example → \`plan/proposals.d/P1-example.yaml\``;
      const violations = proposalParityViolations(bullet, records, readdirSync(f.proposals), new Set(["P1"]));
      if (status === "open") assert.deepEqual(violations, []);
      else {
        assert.equal(violations.length, 1);
        assert.match(violations[0], new RegExp(`P1:.*'${status}'.*'open'`));
      }
    }
    assert.deepEqual(proposalParityViolations(
      "- **P1** `pending` — Example -> plan/proposals.d/missing.yaml",
      records, readdirSync(f.proposals), new Set(["P1"]),
    ), []);
    assert.deepEqual(proposalParityViolations(
      "See **P1** `adopted` in the discussion\n- **P1** without a status",
      records, readdirSync(f.proposals), new Set(["P1"]),
    ), []);
    writeFileSync(join(f.proposals, "P1-example.yaml"), record("P1", "adopted"));
    const touched = touchedProposalIds("diff --git a/plan/proposals.d/P1-example.yaml b/plan/proposals.d/P1-example.yaml\n"
      + "--- a/plan/proposals.d/P1-example.yaml\n+++ b/plan/proposals.d/P1-example.yaml\n"
      + "@@ -3 +3 @@\n-status: open\n+status: adopted");
    assert.match(proposalParityViolations(
      "- **P1** `open` — Example → `plan/proposals.d/P1-example.yaml`",
      loadProposalRecords(f.proposals), readdirSync(f.proposals), touched,
    )[0], /P1:.*'open'.*'adopted'/);
  } finally {
    f.dispose();
  }
});

test("W1-T19048 criterion 3: a touched proposal citing a missing record file is reported", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1-example.yaml"), record());
    const records = loadProposalRecords(f.proposals);
    for (const citation of ["-> plan/proposals.d/P1-missing.yaml", "→ `plan/proposals.d/P1-missing.yaml`"]) {
      const violations = proposalParityViolations(
        `- **P1** \`open\` — Example ${citation}`, records, readdirSync(f.proposals), new Set(["P1"]),
      );
      assert.equal(violations.length, 1);
      assert.match(violations[0], /P1:.*missing record file plan\/proposals\.d\/P1-missing\.yaml/);
    }
    assert.deepEqual(proposalParityViolations(
      "- **P1** `open` — Example -> plan/proposals.d/P1-example.yaml",
      records, readdirSync(f.proposals), new Set(["P1"]),
    ), []);
    assert.equal(proposalParityViolations(
      "- **P1** `adopted` — Example -> plan/proposals.d/P1-missing.yaml",
      records, readdirSync(f.proposals), new Set(["P1"]),
    ).length, 2);
    assert.equal(proposalParityViolations(
      "- **P1** `open` — Example -> plan/proposals.d/P1-example.yaml",
      [], [], new Set(["P1"]),
    ).length, 1);
  } finally {
    f.dispose();
  }
});

test("W1-T19048 criterion 4: an untouched drifted proposal is not reported", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1-example.yaml"), record());
    writeFileSync(join(f.proposals, "P2-example.yaml"), record("P2"));
    const masterPlan = "- **P1** `open` — Example → `plan/proposals.d/P1-example.yaml`\n"
      + "- **P2** `adopted` — Drift → `plan/proposals.d/P2-missing.yaml`";
    const records = loadProposalRecords(f.proposals);
    const files = readdirSync(f.proposals);
    const touched = touchedProposalIds("diff --git a/MASTER-PLAN.md b/MASTER-PLAN.md\n"
      + "--- a/MASTER-PLAN.md\n+++ b/MASTER-PLAN.md\n@@ -1,2 +1,2 @@\n"
      + "-- **P1** `open` — Old title\n+- **P1** `open` — Example\n"
      + " - **P2** `adopted` — Drift → `plan/proposals.d/P2-missing.yaml`");
    assert.deepEqual(proposalParityViolations(masterPlan, records, files, touched), []);
    assert.equal(proposalParityViolations(masterPlan, records, files, new Set(["P2"])).length, 2);
    assert.deepEqual(proposalParityViolations(masterPlan, records, files, new Set()), []);
  } finally {
    f.dispose();
  }
});

test("W1-T19048 criterion 5: a duplicate-id record is still refused by loadProposalRecords", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.proposals, "P1-example.yaml"), record());
    writeFileSync(join(f.proposals, "P1-copy.yaml"), record());
    assert.throws(() => loadProposalRecords(f.proposals), (error: unknown) => {
      assert.ok(error instanceof ProposalRecordError);
      assert.match(error.message, /duplicate proposal id 'P1'/);
      return true;
    });
  } finally {
    f.dispose();
  }
});
