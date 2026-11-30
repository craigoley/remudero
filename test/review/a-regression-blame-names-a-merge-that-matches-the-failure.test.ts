import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { evaluateReviewerHealthNow, loadReviewerHealthState } from "#src/lib/reviewer-health.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

const signature = "required-semantic-incomplete-verdicts";
const issueUrl = "https://github.com/acme/remudero/issues/1";
const classifier = "src/lib/review-outcome-class.ts";
const emitter = "src/lib/required-semantic-review.ts";

function commit(repo: GitRepo, subject: string, files: Record<string, string>): string {
  for (const [path, source] of Object.entries(files)) {
    const file = join(repo.dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  repo.git("add", "src");
  repo.git("commit", "-qm", subject);
  return repo.git("rev-parse", "HEAD");
}

function history(t: TestContext) {
  const repo = gitRepo({ scope: t });
  const healthy = commit(repo, "healthy reviewer (#100)", {
    [classifier]: [
      `import { refusal } from ${JSON.stringify(["", "required-semantic-review.js"].join("./"))};`,
      "export const classifyReviewOutcome = (input) => ({ reason: refusal(input) });",
    ].join("\n"),
    [emitter]: `export function refusal(input) { if (input.required && !input.complete) return "${signature}"; }`,
    "src/lib/review-registry.ts": 'export const registry = ["core"];\n',
  });
  const registry = commit(repo, "add a review registry entry (#101)", {
    "src/lib/review-registry.ts": 'export const registry = ["core", "console"];\n',
  });
  return { repo, healthy, registry };
}

async function regress(repo: GitRepo, healthy: string, regressed: string) {
  const at = "2026-11-26T00:00:00.000Z";
  const row = (codeSha: string, pr: number) => ({
    ts: at,
    reviewer_code_sha: codeSha,
    pr_url: `https://github.com/acme/remudero/pull/${pr}`,
    head_sha: pr.toString(16).padStart(40, "0"),
  });
  const posted = (sha: string, pr: number) => ({ ...row(sha, pr), step: "review.posted", state: "success" });
  const statePath = join(repo.dir, "reviewer-health.json");
  const issues: string[] = [];
  const reverts: string[] = [];
  const decision = await evaluateReviewerHealthNow(
    { originMainSha: regressed },
    statePath,
    async () => ({
      rows: [
        ...Array.from({ length: 100 }, (_, i) => posted("a".repeat(40), i + 1)),
        ...Array.from({ length: 10 }, (_, i) => posted(healthy, i + 101)),
        ...Array.from({ length: 6 }, (_, i) => ({
          ...row(regressed, i + 111), step: "review.semantic_incomplete", reason: signature, reviewer_outcome: "success",
        })),
      ],
      cursor: { liveOffset: 0 },
    }),
    async (args) => repo.git(...args),
    {
      issues: {
        listOpen: async () => [],
        ensureLabel: async () => true,
        create: async (_title, body) => { issues.push(body); return issueUrl; },
      },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      runId: "reviewer-blame",
    },
    {
      openFixPr: async () => assert.fail("the reviewer regression does not request a fix PR"),
      openRevertPr: async (request) => {
        reverts.push(request.offendingSha);
        return { prUrl: "https://github.com/acme/remudero/pull/200" };
      },
    },
    () => {},
    { iso: () => at },
  );
  const incident = loadReviewerHealthState(statePath).incident;
  assert.ok(incident);
  assert.equal(incident.lastHealthySha, healthy);
  assert.deepEqual(incident.signature, [signature]);
  assert.equal(incident.issueUrl, issueUrl);
  assert.equal(issues.length, 1);
  return { incident, issues, reverts, decision };
}

test("W1-T15039 criterion 1: an earlier registry edit is skipped for the merge that touches the signature emitter", async (t) => {
  const { repo, healthy } = history(t);
  const later = commit(repo, "withhold complete semantic reviews (#102)", {
    [emitter]: `export function refusal(input) { if (input.required) return "${signature}"; }`,
  });
  const { incident, reverts } = await regress(repo, healthy, later);
  assert.equal(incident.offending?.sha, later);
  assert.equal(incident.offending?.pr, 102);
  assert.deepEqual(reverts, [later]);
});

test("W1-T15039 criterion 2: a registry-only range escalates with blame unavailable and requests no revert", async (t) => {
  const { repo, healthy, registry } = history(t);
  const { incident, issues, reverts, decision } = await regress(repo, healthy, registry);
  assert.equal(incident.offending, null);
  assert.equal(incident.offendingUnavailable, `no merge in range reaches ${signature}`);
  assert.ok(issues[0]?.includes(incident.offendingUnavailable));
  assert.deepEqual(reverts, []);
  assert.equal(decision.route, "normal");
});

test("W1-T15039: classifier-imported verdict parsing can emit the incident signature", async (t) => {
  const repo = gitRepo({ scope: t });
  const healthy = commit(repo, "healthy reviewer (#110)", {
    [classifier]: [
      'import { parseReviewerVerdicts } from "./review.js";',
      'import { refusal } from "./required-semantic-review.js";',
      "export const classifyReviewOutcome = (input) => ({ reason: refusal(parseReviewerVerdicts(input.lines, input.count)) });",
    ].join("\n"),
    [emitter]: `export function refusal(verdicts) { if (verdicts.includes(undefined)) return "${signature}"; }`,
    "src/lib/review.ts": 'export const parseReviewerVerdicts = (_text, count) => Array(count).fill(undefined);\n',
    "src/lib/review-registry.ts": 'export const registry = ["core"];\n',
  });
  const registry = commit(repo, "add a review registry entry (#111)", {
    "src/lib/review-registry.ts": 'export const registry = ["core", "console"];\n',
  });
  const parser = commit(repo, "parse semantic verdict lines (#112)", {
    "src/lib/review.ts": 'export const parseReviewerVerdicts = (text, count) => text.includes("REVIEW_VERDICT") ? Array(count).fill(true) : Array(count).fill(undefined);\n',
  });
  const { incident, reverts } = await regress(repo, healthy, parser);
  assert.equal(incident.offending?.sha, parser);
  assert.equal(incident.offending?.pr, 112);
  assert.notEqual(incident.offending?.sha, registry);
  assert.deepEqual(reverts, [parser]);
});
