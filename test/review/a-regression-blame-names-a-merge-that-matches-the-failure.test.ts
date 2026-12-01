import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { classifyReviewerHealthRow, evaluateReviewerHealthNow, findOffendingMerge, loadReviewerHealthState } from "#src/lib/reviewer-health.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const signature = "required-semantic-incomplete-verdicts";
const issueUrl = "https://github.com/acme/remudero/issues/1";
const classifier = "src/lib/review-outcome-class.ts";
const emitter = "src/lib/required-semantic-review.ts";
const review = "src/lib/review.ts";
const command = "src/cli/commands/review.ts";
const fixtureImport = (binding: string, file: string, directory = ".") =>
  `import { ${binding} } from ${JSON.stringify([directory, file].join("/"))};`;

function reviewerLibrary(registries: string[], parser = "Array(count).fill(undefined)") {
  return [
    `export const MANDATORY_REGISTRIES = ${JSON.stringify(registries)};`,
    `export const parseReviewerVerdicts = (text, count) => ${parser};`,
    "",
  ].join("\n");
}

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
      fixtureImport("refusal", "required-semantic-review.js"),
      fixtureImport("parseReviewerVerdicts", "review.js"),
      "export const classifyReviewOutcome = (input) => ({ reason: refusal(input, parseReviewerVerdicts(input.lines, input.count)) });",
    ].join("\n"),
    [emitter]: `export function refusal(input) { if (input.required && !input.complete) return ("${signature}"); }`,
    [review]: reviewerLibrary(["core"]),
  });
  const registry = commit(repo, "add a review registry entry (#101)", {
    [review]: reviewerLibrary(["core", "console"]),
  });
  return { repo, healthy, registry };
}

async function regress(repo: GitRepo, healthy: string, regressed: string, reason = signature) {
  const at = "2026-11-26T00:00:00.000Z";
  const row = (codeSha: string, pr: number) => ({
    ts: at,
    reviewer_code_sha: codeSha,
    pr_url: `https://github.com/acme/remudero/pull/${pr}`,
    head_sha: pr.toString(16).padStart(40, "0"),
  });
  const posted = (sha: string, pr: number) => ({ ...row(sha, pr), step: "review.posted", state: "success" });
  const failureStep = reason === signature ? "review.semantic_incomplete" : "review.semantic_setup_refused";
  const statePath = join(repo.dir, `reviewer-health-${regressed}.json`);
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
          ...row(regressed, i + 111), step: failureStep, reason, reviewer_outcome: "success",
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
      ledgerPath: join(repo.dir, `ledger-${regressed}.ndjson`),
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
  assert.deepEqual(incident.signature, [reason]);
  assert.equal(incident.issueUrl, issueUrl);
  assert.equal(issues.length, 1);
  return { incident, issues, reverts, decision };
}

test("W1-T15039 criterion 1: an earlier registry edit is skipped for the merge that touches the signature emitter", async (t) => {
  const { repo, healthy } = history(t);
  const later = commit(repo, "withhold complete semantic reviews (#102)", {
    [emitter]: `export function refusal(input) { if (input.required) return ("${signature}"); }`,
  });
  const { incident, reverts } = await regress(repo, healthy, later);
  assert.equal(incident.offending?.sha, later);
  assert.equal(incident.offending?.pr, 102);
  assert.deepEqual(reverts, [later]);
});

test("W1-T15039 criterion 1 class: a return through a keyed reason table identifies the emitting merge", async (t) => {
  const repo = gitRepo({ scope: t });
  const counts = (lookup: string) => [
    `const reasonsByCount = { 2: "${signature}" };`,
    "export function requiredSemanticRefusal(input) {",
    "  if (!input.required || input.planOnly) return undefined;",
    '  if (input.outcome !== "success") return `required-semantic-${input.outcome}`;',
    `  return ${lookup};`,
    "}",
  ].join("\n");
  const healthy = commit(repo, "permit complete verdicts (#226)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: counts("reasonsByCount[0]"),
    [review]: reviewerLibrary(["core"]),
  });
  commit(repo, "add an unrelated reviewer registry (#227)", { [review]: reviewerLibrary(["core", "console"]) });
  const regressed = commit(repo, "look up a refusal by the actual criterion count (#228)", {
    [emitter]: counts("reasonsByCount[input.criteriaCount] ?? undefined"),
  });
  const { requiredSemanticRefusal } = await import(pathToFileURL(join(repo.dir, emitter)).href);
  const reason = requiredSemanticRefusal({ required: true, planOnly: false, outcome: "success",
    criteriaCount: 2, verdicts: [true, true] });
  assert.equal(reason, signature);
  const { incident, reverts } = await regress(repo, healthy, regressed, reason);
  assert.equal(incident.offending?.sha, regressed);
  assert.equal(incident.offending?.pr, 228);
  assert.deepEqual(reverts, [regressed]);

  const direct = (lookup: string) => counts(lookup).replace('return `required-semantic-${input.outcome}`;', "return undefined;");
  const lookupAlias = direct("selected").replace("  return selected;", [
    "  const reasons = reasonsByCount;",
    "  const selected = reasons[input.criteriaCount];",
    "  return selected;",
  ].join("\n"));
  const alias = commit(repo, "return the looked-up reason through local bindings (#229)", { [emitter]: lookupAlias });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal((await findOffendingMerge(git, healthy, alias, [signature]))?.sha, regressed);
  const arrayLookup = commit(repo, "store reasons in an indexed array (#236)", {
    [emitter]: direct("reasonsByCount[input.criteriaCount]").replace(`{ 2: "${signature}" }`, `[,, "${signature}"]`),
  });
  assert.equal((await findOffendingMerge(git, alias, arrayLookup, [signature]))?.sha, arrayLookup);
  const unusedEntry = commit(repo, "look up another key in the table (#230)", {
    [emitter]: direct("reasonsByCount[0]"),
  });
  assert.equal(await findOffendingMerge(git, healthy, unusedEntry, [signature]), undefined);

  const computedTable = (lookup: string) => [
    "const completeCount = 2;",
    "const missingCount = 0;",
    `const reasonsByCount = { [completeCount]: "${signature}" };`,
    `export const requiredSemanticRefusal = (input: { criteriaCount: number }) => ${lookup};`,
  ].join("\n");
  const fixedKey = commit(repo, "return only the reason for a fixed criterion count (#240)", {
    [emitter]: computedTable("reasonsByCount[missingCount]"),
  });
  assert.equal(await findOffendingMerge(git, unusedEntry, fixedKey, [signature]), undefined);
  commit(repo, "edit the registry while keeping the fixed lookup (#243)", { [review]: reviewerLibrary(["console", "core"]) });
  const computedKey = commit(repo, "select a computed reason entry using the PR criterion count (#241)", {
    [emitter]: computedTable("reasonsByCount[input.criteriaCount]"),
  });
  const { requiredSemanticRefusal: selectReason } = await import(`${pathToFileURL(join(repo.dir, emitter)).href}?computed`);
  const selected = selectReason({ criteriaCount: 2 });
  assert.equal(selected, signature);
  const computedIncident = await regress(repo, fixedKey, computedKey, selected);
  assert.equal(computedIncident.incident.offending?.sha, computedKey);
  assert.deepEqual(computedIncident.reverts, [computedKey]);

  const shadowed = (table: string) => counts("reasonsByCount[input.criteriaCount]")
    .replace(`{ 2: "${signature}" }`, table)
    .replace("requiredSemanticRefusal(input)", "requiredSemanticRefusal(input, [{ reasonsByCount }] = [{ reasonsByCount: {} }], ...otherOptions)");
  const shadowedBase = commit(repo, "read the reason table from a parameter (#254)", { [emitter]: shadowed("{}") });
  const unusedTable = commit(repo, "edit the module table shadowed by the parameter (#255)", {
    [emitter]: shadowed(`{ 2: "${signature}" }`),
  });
  const { requiredSemanticRefusal: readParameter } = await import(`${pathToFileURL(join(repo.dir, emitter)).href}?shadowed`);
  assert.equal(readParameter({ required: true, planOnly: false, outcome: "success", criteriaCount: 2 }), undefined);
  assert.equal(await findOffendingMerge(git, shadowedBase, unusedTable, [signature]), undefined);
});

test("W1-T15039 criterion 1 class: a Map lookup can withhold two complete verdicts", async (t) => {
  const repo = gitRepo({ scope: t });
  const policy = (lookup: string) => [
    "const completeCount = 2;",
    `const entries = [[completeCount, "${signature}"], ["2", "other-reason"]];`,
    "const reasonsByCount = new Map(entries);",
    "export function requiredSemanticRefusal(input) {",
    "  if (!input.required || input.planOnly) return undefined;",
    '  if (input.outcome !== "success") return `required-semantic-${input.outcome}`;',
    `  if (input.verdicts.length !== input.criteriaCount) return "${signature}";`,
    `  return ${lookup};`,
    "}",
  ].join("\n");
  const healthy = commit(repo, "permit complete verdicts (#245)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: policy("undefined"),
    [review]: reviewerLibrary(["core"]),
  });
  commit(repo, "add a reviewer registry entry (#246)", { [review]: reviewerLibrary(["core", "console"]) });
  const otherReason = commit(repo, "look up a reason for a string key (#247)", {
    [emitter]: policy('reasonsByCount.get("2")'),
  });
  const regressed = commit(repo, "look up a refusal by the PR criterion count (#248)", {
    [emitter]: policy('reasonsByCount?.["get"](input.criteriaCount) ?? undefined'),
  });
  const { requiredSemanticRefusal } = await import(pathToFileURL(join(repo.dir, emitter)).href);
  const selected = requiredSemanticRefusal({ required: true, planOnly: false, outcome: "success",
    criteriaCount: 2, verdicts: [true, true] });
  assert.equal(selected, signature);
  const result = await regress(repo, healthy, regressed, selected);
  assert.equal(result.incident.offending?.sha, regressed);
  assert.equal(result.incident.offending?.pr, 248);
  assert.deepEqual(result.reverts, [regressed]);
  assert.equal(await findOffendingMerge(async (args) => repo.git(...args), healthy, otherReason, [selected]), undefined);
});

test("W1-T15039 criterion 2 class: skipped-review diagnostics alone leave a counted refusal without blame", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const repo = gitRepo({ scope: t });
  const source = (diagnostic: string) => [
    "export function review(input) {",
    "  if (!input.metadata) {",
    `    log("review.reviewer.skipped", { reason: "${reason}", missing: input.missing, ${diagnostic} });`,
    "    if (input.setupDecision.class === 'refused') {",
    `      log("review.semantic_setup_refused", { reason: "${reason}", head_sha: input.head, pr_url: input.pr });`,
    "      return 2;",
    "    }",
    "  }",
    "}",
  ].join("\n");
  const healthy = commit(repo, "record setup refusals independently of skipped reviews (#231)", {
    [classifier]: `export function classifyReviewOutcome(input) { if (input.missing) return { reason: "${reason}" }; }`,
    [command]: source(""),
  });
  commit(repo, "add a diagnostic field to skipped reviews (#232)", { [command]: source("diagnostic: true") });
  commit(repo, "repeat the reason in nested diagnostic context (#244)", {
    [command]: source(`details: { reason: "${reason}" }`),
  });
  const reflowed = source('detail: "metadata unavailable"')
    .replace('log("review.reviewer.skipped", {', 'log(`review.reviewer.skipped`, {\n     ');
  const diagnostic = commit(repo, "reflow the skipped-review diagnostic with a renamed field (#233)", { [command]: reflowed });
  assert.equal(classifyReviewerHealthRow({ step: "review.reviewer.skipped", reason,
    pr_url: "https://github.com/acme/remudero/pull/3", head_sha: "a".repeat(40) }), undefined);
  const { incident, issues, reverts } = await regress(repo, healthy, diagnostic, reason);
  assert.equal(incident.offending, null);
  assert.equal(incident.offendingUnavailable, `no merge in range reaches ${reason}`);
  assert.ok(issues[0]?.includes(incident.offendingUnavailable));
  assert.deepEqual(reverts, []);

  const changedDecision = reflowed.replace("=== 'refused'", "!== 'refused'");
  const realChange = commit(repo, "count a different setup decision as a refusal (#234)", { [command]: changedDecision });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal((await findOffendingMerge(git, healthy, realChange, [reason]))?.sha, realChange);
  const outerGuard = commit(repo, "require metadata when deciding whether to record a refusal (#235)", {
    [command]: changedDecision.replace("if (!input.metadata)", "if (input.metadata)"),
  });
  assert.equal((await findOffendingMerge(git, diagnostic, outerGuard, [reason]))?.sha, realChange);
  assert.equal((await findOffendingMerge(git, realChange, outerGuard, [reason]))?.sha, outerGuard);

  const sharedLine = source("diagnostic: true").replace(
    /(    log\([^\n]+)\n(    if [^\n]+)\n(      log\([^\n]+)/, "$2\n  $1$3",
  );
  const adjacent = commit(repo, "put diagnostic and counted events on the same line (#237)", { [command]: sharedLine });
  const wording = commit(repo, "change the diagnostic field beside the counted event (#238)", {
    [command]: sharedLine.replace("diagnostic: true", 'detail: "metadata unavailable"'),
  });
  assert.equal(await findOffendingMerge(git, adjacent, wording, [reason]), undefined);
  const nestedDiagnostic = commit(repo, "add nested context beside the counted event (#242)", {
    [command]: sharedLine.replace("diagnostic: true", 'details: { fields: ["risk", "budget"], diagnostic: true }'),
  });
  const nestedIncident = await regress(repo, wording, nestedDiagnostic, reason);
  assert.equal(nestedIncident.incident.offending, null);
  assert.equal(nestedIncident.incident.offendingUnavailable, `no merge in range reaches ${reason}`);
  assert.deepEqual(nestedIncident.reverts, []);
  const effect = commit(repo, "evaluate a helper before recording the counted event (#239)", {
    [command]: sharedLine.replace("diagnostic: true", 'details: { fields: ["risk", "budget"], diagnostic: prepareRefusal() }'),
  });
  assert.equal((await findOffendingMerge(git, nestedDiagnostic, effect, [reason]))?.sha, effect);
});

test("W1-T15039 criterion 2 class: local event-name bindings preserve diagnostic-only squashes", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const repo = gitRepo({ scope: t });
  const source = [
    "export function review(input, log) {",
    "  if (!input.metadata) {",
    `    log("review.reviewer.skipped", { reason: "${reason}", missing: input.missing });`,
    '    if (input.setupDecision.class === "refused") {',
    `      log("review.semantic_setup_refused", { reason: "${reason}", head_sha: input.head, pr_url: input.pr });`,
    "      return 2;",
    "    }",
    "  }",
    "}",
  ].join("\n");
  const healthy = commit(repo, "record skipped reviews and counted refusals (#249)", {
    [classifier]: `export function classifyReviewOutcome(input) { if (input.missing) return { reason: "${reason}" }; }`,
    [command]: source,
  });
  const aliased = source.replace('log("review.reviewer.skipped",',
    'const skipped = "review.reviewer.skipped";\n    log(skipped,');
  commit(repo, "name the skipped-review event locally (#250)", { [command]: aliased });
  const chained = aliased.replace('const skipped = "review.reviewer.skipped";',
    'const prefix = "review.reviewer."; const skipped = prefix + "skipped";');
  const diagnostic = commit(repo, "build the skipped-review event from local constants (#251)", { [command]: chained });
  const result = await regress(repo, healthy, diagnostic, reason);
  assert.equal(result.incident.offending, null);
  assert.equal(result.incident.offendingUnavailable, `no merge in range reaches ${reason}`);
  assert.ok(result.issues[0]?.includes(result.incident.offendingUnavailable));
  assert.deepEqual(result.reverts, []);

  const onCountedLine = chained.replace(/(    const prefix[^\n]+)\n(    log\([^\n]+)\n(    if [^\n]+)\n(      log\([^\n]+)/,
    "$3\n  $1 $2 $4");
  const inlined = onCountedLine.replace(/const prefix .*?log\(skipped,/, 'log("review.reviewer.skipped",');
  const adjacent = commit(repo, "put the diagnostic beside the counted refusal (#252)", { [command]: inlined });
  const local = commit(repo, "extract the event name on the shared line (#253)", { [command]: onCountedLine });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, adjacent, local, [reason]), undefined);
  const changedGuard = commit(repo, "change which setup decisions count as refusals (#254)", {
    [command]: onCountedLine.replace('=== "refused"', '!== "refused"'),
  });
  assert.equal((await findOffendingMerge(git, adjacent, changedGuard, [reason]))?.sha, changedGuard);
});

test("W1-T15039 criterion 1 class: setup refusal follows the failing module imported by its branch", async (t) => {
  const reason = "semantic-setup-unavailable";
  const repo = gitRepo({ scope: t });
  const healthy = commit(repo, "healthy setup path (#130)", {
    [classifier]: `export function classify(input) { if (input.setup_unavailable) return { reason: "${reason}" }; return { reason: "review-gates-complete" }; }`,
    [command]: [
      fixtureImport("resolveMount", "mounts.js", ["..", "..", "lib"].join("/")),
      fixtureImport("renderWorkerSettings", "worker.js", ["..", "..", "lib"].join("/")),
      "export async function review() {",
      "  try {",
      "    return renderWorkerSettings(resolveMount());",
      "  } catch (error) {",
      `    log("review.semantic_setup_refused", { reason: "${reason}" });`,
      "  }",
      "}",
    ].join("\n"),
    "src/lib/mounts.ts": "export function resolveMount() {\n  return Boolean(true);\n}\n",
    "src/lib/worker.ts": "export function renderWorkerSettings(mount) { return mount; }\nexport function spawnWorker() { return 1; }\n",
    [review]: reviewerLibrary(["core"]),
  });
  const registry = commit(repo, "add an unrelated review registry entry (#131)", {
    [review]: reviewerLibrary(["core", "console"]),
  });
  commit(repo, "change unrelated worker spawning (#139)", {
    "src/lib/worker.ts": "export function renderWorkerSettings(mount) { return mount; }\nexport function spawnWorker() { return 2; }\n",
  });
  const commentOnly = commit(repo, "explain how reviewer mounts are resolved (#165)", {
    "src/lib/mounts.ts": "export function resolveMount() {\n  // Select the reviewer mount.\n  return Boolean(true);\n}\n",
  });
  const explain = commit(repo, "document the mount return value inline (#166)", {
    "src/lib/mounts.ts": "export function resolveMount() {\n  // Select the reviewer mount.\n  return Boolean(true); // The fixture mount is ready.\n}\n",
  });
  assert.equal(await findOffendingMerge(async (args) => repo.git(...args), commentOnly, explain, [reason]), undefined);
  const annotated = commit(repo, "document the reviewer mount's return type (#170)", {
    "src/lib/mounts.ts": "export function resolveMount(): boolean {\n  // Select the reviewer mount.\n  return Boolean(true); // The fixture mount is ready.\n}\n",
  });
  assert.equal(await findOffendingMerge(async (args) => repo.git(...args), explain, annotated, [reason]), undefined);
  const wrapped = commit(repo, "wrap the mount's return expression (#174)", {
    "src/lib/mounts.ts": "export function resolveMount(): boolean {\n  // Select the reviewer mount.\n  return Boolean(\n    true,\n  );\n}\n",
  });
  const reflowed = commit(repo, "put the parenthesized return on one line (#175)", {
    "src/lib/mounts.ts": "export function resolveMount(): boolean {\n  // Select the reviewer mount.\n  return Boolean(true);\n}\n",
  });
  assert.equal(await findOffendingMerge(async (args) => repo.git(...args), wrapped, reflowed, [reason]), undefined);
  const mountChange = commit(repo, "change reviewer mount setup (#132)", {
    "src/lib/mounts.ts": [
      "enum MountState { Ready, Unavailable }",
      "export function resolveMount() { throw new Error(String(MountState.Unavailable)); }",
      "",
    ].join("\n"),
  });
  const { incident, reverts } = await regress(repo, healthy, mountChange, reason);
  assert.equal(incident.offending?.sha, mountChange);
  assert.notEqual(incident.offending?.sha, registry);
  assert.deepEqual(reverts, [mountChange]);
});

test("W1-T15039 criterion 1 class: setup refusals reach the validation call's arguments", async (t) => {
  const reason = "semantic-setup-unavailable";
  const repo = gitRepo({ scope: t });
  const reviewer = (path: string, message = "Unable to load the task narrative.") => [
    fixtureImport("validateWorkerSettingsFile", "settings.js", ["..", "..", "lib"].join("/")),
    "class ReviewState { constructor(public settingsFile: string) {} }",
    "export function review(settingsFile) {",
    `  if (!settingsFile) console.error(${JSON.stringify(message)});`,
    "  try {",
    `    validateWorkerSettingsFile(${path});`,
    "  } catch (error) {",
    `    log("review.semantic_setup_refused", { reason: "${reason}" });`,
    "  }",
    "}",
  ].join("\n");
  const healthy = commit(repo, "validate the generated settings file (#190)", {
    [classifier]: `export function classify(input) { return input.setupFailed ? { reason: "${reason}" } : {}; }`,
    [command]: reviewer("settingsFile"),
    [review]: reviewerLibrary(["core"]),
  });
  commit(repo, "edit a registry unrelated to setup (#191)", { [review]: reviewerLibrary(["core", "console"]) });
  const formatting = commit(repo, "wrap the validation call without changing the path (#195)", {
    [command]: reviewer("\n      settingsFile,\n    ", "Task narrative could not be loaded."),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, formatting, [reason]), undefined);
  const regressed = commit(repo, "validate an empty path instead (#192)", { [command]: reviewer('""') });
  assert.equal((await findOffendingMerge(git, healthy, regressed, [reason]))?.sha, regressed);
});

test("W1-T15039 criterion 2 class: console wording and layout do not change a recorded metadata refusal", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const repo = gitRepo({ scope: t });
  const reviewer = (message: string, wrap = false, status = "Task metadata is missing.") => [
    "export function review(input) {",
    "  if (!input.metadata) {",
    wrap ? `    console.error(\n      ${JSON.stringify(message)},\n    );` : `    console.error(${JSON.stringify(message)});`,
    "    recordSetupReplay(replaySetupInput, setupDecision);",
    '    log("review.semantic_setup_refused", {',
    `      reason: "${reason}",`,
    "    });",
    `    publishUnreadHoldFor(${JSON.stringify(status)});`,
    "    return 2;",
    "  }",
    "}",
  ].join("\n");
  const healthy = commit(repo, "record missing metadata separately from console wording (#193)", {
    [classifier]: `export function classify(input) { return input.missing ? { reason: "${reason}" } : {}; }`,
    [command]: reviewer("Metadata is unavailable; review did not run."),
  });
  const wording = commit(repo, "clarify the console message (#194)", { [command]: reviewer("Review needs the task metadata; see the ledger.") });
  const formatting = commit(repo, "wrap the console message (#206)", { [command]: reviewer("Review needs the task metadata; see the ledger.", true) });
  const quoting = commit(repo, "swap to a static template literal (#209)", {
    [command]: reviewer("Review needs the task metadata; see the ledger.", true)
      .replace('"Review needs the task metadata; see the ledger."', '`Review needs the task metadata; see the ledger.`'),
  });
  const concatenated = commit(repo, "split the static diagnostic string (#211)", {
    [command]: reviewer("Review needs the task metadata; see the ledger.", true)
      .replace('"Review needs the task metadata; see the ledger."', '"Review needs the task metadata; " + `see the ledger.`'),
  });
  const dynamic = commit(repo, "call a helper while logging the refusal (#212)", {
    [command]: reviewer("Review needs the task metadata; see the ledger.", true)
      .replace('"Review needs the task metadata; see the ledger."', '"Review needs the task metadata; " + prepareRefusal()'),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, wording, [reason]), undefined);
  assert.equal(await findOffendingMerge(git, wording, formatting, [reason]), undefined);
  assert.equal(await findOffendingMerge(git, formatting, quoting, [reason]), undefined);
  assert.equal(await findOffendingMerge(git, quoting, concatenated, [reason]), undefined);
  assert.equal((await findOffendingMerge(git, concatenated, dynamic, [reason]))?.sha, dynamic);
  const pendingWithDynamicArgument = reviewer("Review needs the task metadata; see the ledger.", true, "Load the task definition to continue.")
    .replace('"Review needs the task metadata; see the ledger."', '"Review needs the task metadata; " + prepareRefusal()');
  const pending = commit(repo, "reword the pending status after recording refusal (#216)", { [command]: pendingWithDynamicArgument });
  assert.equal(await findOffendingMerge(git, dynamic, pending, [reason]), undefined);
  const replayCall = "recordSetupReplay(replaySetupInput, setupDecision);";
  const replayProjection = commit(repo, "change only the data sent to replay telemetry (#222)", {
    [command]: pendingWithDynamicArgument.replace(replayCall, 'recordSetupReplay(replaySetupInput, { ...setupDecision, message: "replay only" });'),
  });
  assert.equal(await findOffendingMerge(git, pending, replayProjection, [reason]), undefined);
  const replayEffect = commit(repo, "invoke policy input handling before logging the refusal (#223)", {
    [command]: pendingWithDynamicArgument.replace(replayCall, "recordSetupReplay(replaySetupInput, changeReviewInputs(setupDecision));"),
  });
  assert.equal((await findOffendingMerge(git, replayProjection, replayEffect, [reason]))?.sha, replayEffect);
});

test("W1-T15039 criterion 1 class: an earlier assignment can change the semantic refusal guard", async (t) => {
  const repo = gitRepo({ scope: t });
  const policy = (verdicts: string) => [
    "export function refusal(input) {",
    `  const verdicts = ${verdicts};`,
    "  if (verdicts.length !== input.expected) {",
    `    const reason: string = "${signature}";`,
    "    return (reason);",
    "  }",
    "  return undefined;",
    "}",
  ].join("\n");
  const healthy = commit(repo, "healthy semantic policy (#151)", {
    [classifier]: [
      fixtureImport("refusal", "required-semantic-review.js"),
      "export function classifyReviewOutcome(input) { return { reason: refusal(input) }; }",
    ].join("\n"),
    [emitter]: policy("input.verdicts"),
    [review]: reviewerLibrary(["core"]),
  });
  commit(repo, "add a registry entry unrelated to refusal (#152)", {
    [review]: reviewerLibrary(["core", "console"]),
  });
  const regressed = commit(repo, "drop verdicts before the refusal guard (#153)", { [emitter]: policy("[]") });
  const { incident, reverts } = await regress(repo, healthy, regressed);
  assert.equal(incident.offending?.sha, regressed);
  assert.deepEqual(reverts, [regressed]);
});

test("W1-T15039 criterion 1 class: a multiline grouped refusal includes its changing guard", async (t) => {
  const repo = gitRepo({ scope: t });
  const policy = (threshold: number) => [
    "export function refusal(input: { criteriaCount: number; outcome: string }) {",
    '  if (input.outcome !== "success") return `required-semantic-${input.outcome}`;',
    `  if (input.criteriaCount <= ${threshold}) {`,
    "    return (",
    `      "${signature}"`,
    "    );",
    "  }",
    "  return undefined;",
    "}",
  ].join("\n");
  const healthy = commit(repo, "only refuse reviews with no criteria (#213)", {
    [classifier]: [
      fixtureImport("refusal", "required-semantic-review.js"),
      "export function classifyReviewOutcome(input) { return { reason: refusal(input) }; }",
    ].join("\n"),
    [emitter]: policy(0),
    [review]: reviewerLibrary(["core"]),
  });
  commit(repo, "add an unrelated registry entry (#214)", { [review]: reviewerLibrary(["core", "console"]) });
  const regressed = commit(repo, "refuse reviews with up to two criteria (#215)", { [emitter]: policy(2) });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal((await findOffendingMerge(git, healthy, regressed, [signature]))?.sha, regressed);

  const modulePolicy = (threshold: number, unrelated: string) => [
    `const INITIAL_THRESHOLD = ${threshold};`,
    "const MIN_CRITERIA = INITIAL_THRESHOLD;",
    `export const label = "${unrelated}";`,
    policy(0).replace("input.criteriaCount <= 0", "input.criteriaCount <= MIN_CRITERIA"),
  ].join("\n");
  const moduleHealthy = commit(repo, "read the same threshold from a module declaration (#217)", { [emitter]: modulePolicy(2, "core") });
  commit(repo, "change an unrelated declaration (#218)", { [emitter]: modulePolicy(2, "console") });
  const raised = commit(repo, "raise the guard through a module-level alias (#219)", { [emitter]: modulePolicy(3, "console") });
  assert.equal((await findOffendingMerge(git, moduleHealthy, raised, [signature]))?.sha, raised);

  const withFallback = (expression: string) =>
    modulePolicy(3, "console").replace("return undefined;", `return ${expression};`);
  const unreachable = commit(repo, "leave a refusal in an unreachable branch (#224)", {
    [emitter]: withFallback(`false ? "${signature}" : undefined`),
  });
  assert.equal(await findOffendingMerge(git, raised, unreachable, [signature]), undefined);
  const conditional = commit(repo, "also refuse selected complete verdicts (#225)", {
    [emitter]: withFallback(`input.criteriaCount === 4 ? "${signature}" : undefined`),
  });
  assert.equal((await findOffendingMerge(git, unreachable, conditional, [signature]))?.sha, conditional);
  const prefix = "required-semantic-";
  const fallback = commit(repo, "return the same refusal for otherwise complete verdicts (#220)", {
    [emitter]: withFallback(`"${prefix}" + "${signature.slice(prefix.length)}"`),
  });
  assert.equal((await findOffendingMerge(git, conditional, fallback, [signature]))?.sha, fallback);
});

test("W1-T15039 criterion 1 class: a classifier-table setup refusal emitted by run-task remains attributable", async (t) => {
  const reason = "semantic-setup-unavailable";
  const repo = gitRepo({ scope: t });
  const roots = [
    fixtureImport("classifyReviewOutcome", "lib/review-outcome-class.js"),
    "export async function runReview() {",
    "  return classifyReviewOutcome({ setup_unavailable: true });",
    "}",
    "export async function reviewCommand() { return runReview(); }",
    "export function buildFreshTreeReviewRunner() { return 1; }",
    "export function spawnRmdReviewForFreshTree() { return 2; }",
  ].join("\n");
  const healthy = commit(repo, "healthy run-task outcome path (#133)", {
    [classifier]: `export function classifyReviewOutcome(input) { if (input.setup_unavailable) return { reason: "${reason}" }; }`,
    "src/run-task.ts": roots,
  });
  const reached = commit(repo, "emit setup outcome from run-task (#134)", {
    "src/run-task.ts": roots.replace("  return classifyReviewOutcome({ setup_unavailable: true });", [
      "  const result = classifyReviewOutcome({ setup_unavailable: true });",
      "  log(\"review.semantic_setup_refused\", result);",
      "  return result;",
    ].join("\n")),
  });
  const { incident, reverts } = await regress(repo, healthy, reached, reason);
  assert.equal(incident.offending?.sha, reached);
  assert.deepEqual(reverts, [reached]);
});

test("W1-T15039 criterion 1 class: the first review-path input change stays blamed when a later classifier emits the signature", async (t) => {
  const repo = gitRepo({ scope: t });
  const runTask = (defaultSetup: string) => [
    fixtureImport("classifyReviewOutcome", "lib/review-outcome-class.js"),
    "export async function runReview() {",
    `  return classifyReviewOutcome({ setup_unavailable: ${defaultSetup} });`,
    "}",
    "export async function reviewCommand(input) { return runReview(input); }",
    "export function buildFreshTreeReviewRunner() { return 1; }",
    "export function spawnRmdReviewForFreshTree() { return 2; }",
  ].join("\n");
  const healthy = commit(repo, "healthy review path inputs (#154)", {
    [classifier]: 'export function classifyReviewOutcome(input) { return { reason: "review-gates-complete" }; }',
    "src/run-task.ts": runTask("false"),
  });
  const firstReaching = commit(repo, "change review metadata defaults (#155)", {
    "src/run-task.ts": runTask("true"),
  });
  const regressed = commit(repo, "emit the semantic refusal signature (#156)", {
    [classifier]: `export function classifyReviewOutcome(input) { if (input.setup_unavailable) return { reason: "semantic-setup-unavailable" }; return { reason: "review-gates-complete" }; }`,
  });
  const { incident, reverts } = await regress(repo, healthy, regressed, "semantic-setup-unavailable");
  assert.equal(incident.offending?.sha, firstReaching);
  assert.equal(incident.offending?.pr, 155);
  assert.deepEqual(reverts, [firstReaching]);
});

test("W1-T15039 criterion 1 class: a reachable legacy refusal is found without a classifier call", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const repo = gitRepo({ scope: t });
  const runTask = (missing: boolean) => [
    "export async function runReview() {",
    `  const taskRisk = ${missing ? "undefined" : '"medium"'};`,
    `  const taskBudgetUsd = ${missing ? "undefined" : "10"};`,
    `  if (taskRisk === undefined || taskBudgetUsd === undefined) return { reason: "${reason}" };`,
    "  return { taskRisk, taskBudgetUsd };",
    "}",
    "export async function reviewCommand() { return runReview(); }",
    "export function buildFreshTreeReviewRunner() { return reviewCommand; }",
    "export function spawnRmdReviewForFreshTree() { return buildFreshTreeReviewRunner(); }",
  ].join("\n");
  const healthy = commit(repo, "healthy legacy metadata path (#159)", {
    [classifier]: `export function classify(input) { if (input.missing) return { reason: "${reason}" }; return { reason: "review-gates-complete" }; }`,
    "src/run-task.ts": runTask(false),
  });
  const refusal = commit(repo, "refuse unavailable review metadata (#160)", {
    "src/run-task.ts": runTask(true),
  });
  const { incident, reverts } = await regress(repo, healthy, refusal, reason);
  assert.equal(incident.offending?.sha, refusal);
  assert.deepEqual(reverts, [refusal]);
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

test("W1-T15039 criterion 1 class: a metadata refusal follows the path into plan resolution", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const repo = gitRepo({ scope: t });
  const commandSource = (path: string) => [
    fixtureImport("resolvePlanCriteriaAtHeadAsync", "review.js", "../../lib"),
    "export async function runReview() {",
    "  let taskRisk, taskBudgetUsd, headTaskResolved, resolverDivergence;",
    `  const resolved = await resolvePlanCriteriaAtHeadAsync("${path}");`,
    "  taskRisk = resolved.taskRisk;",
    "  taskBudgetUsd = resolved.taskBudgetUsd;",
    "  headTaskResolved = resolved.divergence === undefined;",
    "  resolverDivergence = resolved.divergence;",
    "  if (headTaskResolved && resolverDivergence === undefined) return;",
    "  if (taskRisk === undefined || taskBudgetUsd === undefined) {",
    `    log("review.semantic_setup_refused", { reason: "${reason}" });`,
    "  }",
    "}",
  ].join("\n");
  const library = (registries: string[], path: string) => reviewerLibrary(registries) +
    `export async function resolvePlanCriteriaAtHeadAsync(path) { return loadPlanAtRefAsync(${path}); }\n`;
  const healthy = commit(repo, "resolve the head task plan (#257)", {
    [classifier]: `export const classifyReviewOutcome = () => ({ reason: "${reason}" });`,
    [review]: library(["core"], "path"),
    [command]: commandSource("plan/tasks.yaml"),
  });
  const registry = commit(repo, "add an unrelated reviewer registry (#258)", { [review]: library(["core", "console"], "path") });
  const resolver = commit(repo, "read the wrong file inside the resolver (#259)", { [review]: library(["core", "console"], 'path + ".x"') });
  const caller = commit(repo, "pass the wrong file into the resolver (#260)", { [command]: commandSource("plan/tasks.yml") });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, registry, [reason]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, resolver, [reason]))?.sha, resolver);
  assert.equal((await findOffendingMerge(git, resolver, caller, [reason]))?.sha, caller);
});

test("W1-T15039 criterion 1 class: metadata refusal follows the replay input to the task record check", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const sweep = "src/lib/sweep.ts";
  const repo = gitRepo({ scope: t });
  const commandSource = [
    fixtureImport("headLacksOwnTaskRecord", "sweep.js", "../../lib"),
    fixtureImport("classifyReviewOutcome", "review-outcome-class.js", "../../lib"),
    "export function runReview(atHead, atMain, untasked) {",
    "  const setupDefaults = { required_semantic: true };",
    "  let ownTaskRecordMissing = false;",
    "  if (atHead && atMain) {",
    "    if (!atHead.present) {",
    "      ownTaskRecordMissing = headLacksOwnTaskRecord(atHead, atMain);",
    "    }",
    "  }",
    "  const setupInputs = {",
    "    ...setupDefaults,",
    '    "own_task_record_missing": ownTaskRecordMissing,',
    "    untasked,",
    "    verdict_lines: [],",
    "  };",
    "  const setupDecision = classifyReviewOutcome(setupInputs);",
    "  if (setupDecision.class === 'refused') {",
    '    console.error("metadata is unavailable");',
    `    log("review.semantic_setup_refused", { reason: "${reason}" });`,
    "  }",
    "}",
  ].join("\n");
  const sweepSource = "export function headLacksOwnTaskRecord(atHead, atMain) { return !atHead.present && atMain.present; }";
  const healthy = commit(repo, "record replay metadata for the review decision (#273)", {
    [classifier]: `export function classifyReviewOutcome(input) { if (input.required_semantic && !input.untasked && !input.own_task_record_missing) return { class: "refused", reason: "${reason}" }; }`,
    [review]: reviewerLibrary(["core"]),
    [sweep]: sweepSource,
    [command]: commandSource,
  });
  const diagnosticCommand = commandSource.replace("verdict_lines: []", 'verdict_lines: ["PASS"]').replace("metadata is unavailable", "metadata is missing");
  const diagnostic = commit(repo, "change an unread replay field and the console message (#274)", { [command]: diagnosticCommand });
  const producer = commit(repo, "treat a missing task record as present (#275)", {
    [sweep]: sweepSource.replace("!atHead.present && atMain.present", "false"),
  });
  const projection = commit(repo, "drop the own-task record input (#276)", {
    [command]: commandSource.replace('"own_task_record_missing": ownTaskRecordMissing', '"own_task_record_missing": false'),
  });
  repo.git("checkout", "--detach", diagnostic);
  const outerGuard = commit(repo, "skip resolution for a task we can read (#277)", {
    [command]: diagnosticCommand.replace("if (atHead && atMain)", "if (!atHead && atMain)"),
  });
  repo.git("checkout", "--detach", diagnostic);
  const nestedGuard = commit(repo, "skip the own-task check on a missing record (#278)", {
    [command]: diagnosticCommand.replace("if (!atHead.present)", "if (atHead.present)"),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, diagnostic, [reason]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, producer, [reason]))?.sha, producer);
  assert.equal((await findOffendingMerge(git, producer, projection, [reason]))?.sha, projection);
  assert.equal((await findOffendingMerge(git, diagnostic, outerGuard, [reason]))?.sha, outerGuard);
  assert.equal((await findOffendingMerge(git, diagnostic, nestedGuard, [reason]))?.sha, nestedGuard);
});

test("W1-T15039 criterion 1 class: a spawn failure follows snapshot creation inside its try block", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const commandSource = (path: string, parseVerdicts = "parseReviewerVerdicts", evidenceFile = "review-input.json") => [
    "function materializeReviewerSnapshot(source) {",
    `  return cloneCheckout(${path});`,
    "}",
    "export async function runReview() {",
    "  let reviewerSpawnFailed = false;",
    "  try {",
    '    await withTempDir("review", async () => {',
    "      const snapshot = materializeReviewerSnapshot(source);",
    `      const evidencePath = join(snapshot.cwd, ".git", "${evidenceFile}");`,
    "      writeFileSync(evidencePath, evidence);",
    "      const reviewer = await spawnWorker(snapshot);",
    `      ${parseVerdicts}(reviewer);`,
    "    });",
    "  } catch (error) {",
    "    reviewerSpawnFailed = true;",
    "  }",
    "  return reviewerOutcome({ spawnError: reviewerSpawnFailed });",
    "}",
  ].join("\n");
  const healthy = commit(repo, "materialize a usable reviewer checkout (#261)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: 'export function requiredSemanticRefusal(input) { return `required-semantic-${input.outcome}`; }',
    [review]: reviewerLibrary(["core"]),
    [command]: commandSource("source"),
  });
  const registry = commit(repo, "add a registry unrelated to cloning (#262)", { [review]: reviewerLibrary(["core", "console"]) });
  const parsed = commit(repo, "parse the already-started reviewer's verdicts differently (#264)", {
    [command]: commandSource("source", "parseReviewerUnable"),
  });
  const snapshot = commit(repo, "clone a missing source path (#263)", {
    [command]: commandSource('source + ".missing"', "parseReviewerUnable"),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, registry, [reason]), undefined);
  assert.equal(await findOffendingMerge(git, healthy, parsed, [reason]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, snapshot, [reason]))?.sha, snapshot);
  const evidence = commit(repo, "write reviewer evidence into a missing directory (#265)", {
    [command]: commandSource('source + ".missing"', "parseReviewerUnable", "missing/review-input.json"),
  });
  assert.equal((await findOffendingMerge(git, snapshot, evidence, [reason]))?.sha, evidence);
});

test("W1-T15039 criterion 1 class: an unclassified downgrade follows replay inputs and its hold lookup", async (t) => {
  const reason = "downgrade-unclassified";
  const repo = gitRepo({ scope: t });
  const commandSource = (clauses: string, head: string, held: boolean) => [
    "function unclassifiedHoldRecorded(head) {",
    `  if (!head) return ${held};`,
    "  return ledgerHasHold(head);",
    "}",
    "export async function runReview() {",
    `  const downgradeUnclassified = unclassifiedDowngrades(semantic, ${clauses}, criteria);`,
    "  if (downgradeUnclassified.length > 0) {",
    "    replayInput = { ...replayInput, downgrade_unclassified: downgradeUnclassified,",
    `      downgrade_unclassified_withheld: await unclassifiedHoldRecorded(${head}) };`,
    "  }",
    "  return classifyReviewOutcome(replayInput);",
    "}",
  ].join("\n");
  const healthy = commit(repo, "resolve unclassified downgrades and prior holds (#266)", {
    [classifier]: `export const DOWNGRADE_UNCLASSIFIED = "${reason}";\n` +
      "export const classifyReviewOutcome = (input) => ({ reason: input.downgrade_unclassified.length && DOWNGRADE_UNCLASSIFIED });",
    [review]: reviewerLibrary(["core"]),
    [command]: commandSource("semanticClauses", "headSha", true),
  });
  const registry = commit(repo, "add an unrelated reviewer registry (#267)", { [review]: reviewerLibrary(["core", "console"]) });
  const classification = commit(repo, "discard clause explanations before deciding whether to withhold (#268)", {
    [command]: commandSource("[]", "headSha", true),
  });
  const lookup = commit(repo, "look up a hold with the wrong head (#269)", {
    [command]: commandSource("[]", "headSha.slice(0, 7)", true),
  });
  const holdReader = commit(repo, "fail open when there is no hold identity (#270)", {
    [command]: commandSource("[]", "headSha.slice(0, 7)", false),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, registry, [reason]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, classification, [reason]))?.sha, classification);
  assert.equal((await findOffendingMerge(git, classification, lookup, [reason]))?.sha, lookup);
  assert.equal((await findOffendingMerge(git, lookup, holdReader, [reason]))?.sha, holdReader);
});

test("W1-T15039 criterion 1 class: a templated spawn refusal follows the reviewer outcome producer", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const healthy = commit(repo, "healthy reviewer outcome path (#135)", {
    [classifier]: [
      fixtureImport("refusal", "required-semantic-review.js"),
      fixtureImport("parseReviewerVerdicts", "review.js"),
      "export function classifyReviewOutcome(input) { return { reason: refusal(input.reviewer_outcome) }; }",
    ].join("\n"),
    [emitter]: 'export function refusal(outcome) { if (outcome !== "success") return `required-semantic-${outcome}`; }',
    [review]: 'export function reviewerOutcome(input) { return input.subtype ?? "unknown"; }\n',
  });
  const regressed = commit(repo, "misclassify successful reviewer exits as spawn errors (#136)", {
    [review]: 'export function reviewerOutcome(input) { if (input.subtype === "success") return "spawn_error"; return "unknown"; }\n',
  });
  const offending = await findOffendingMerge(async (args) => repo.git(...args), healthy, regressed, [reason]);
  assert.equal(offending?.sha, regressed);
});

test("W1-T15039 criterion 1 class: a computed worker fallback can report a spawn error", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const reviewSource = [
    "export function reviewerOutcome(opts) {",
    '  if (opts.spawnError) return "spawn_error";',
    '  return opts.subtype ?? "unknown";',
    "}",
  ].join("\n");
  const healthy = commit(repo, "preserve the worker subtype (#160)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: 'export function requiredSemanticRefusal(input) { return `required-semantic-${input.outcome}`; }',
    [review]: reviewSource,
  });
  const regressed = commit(repo, "report a completed worker as a spawn error (#161)", {
    [review]: reviewSource.replace('return opts.subtype ?? "unknown";',
      'return opts.subtype === "success" ? "spawn_error" : opts.subtype ?? "unknown";'),
  });
  assert.equal((await findOffendingMerge(async (args) => repo.git(...args), healthy, regressed, [reason]))?.sha, regressed);
});

test("W1-T15039 criterion 2 class: verdict-parser wiring is irrelevant to worker refusals", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const wiring = (parsers: string, outcome: string, verdicts: string) => [
    fixtureImport(parsers, "review.js"),
    fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    "export function classifyReviewOutcome(input) {",
    "  if (input.semantic) {",
    "    const reason = requiredSemanticRefusal({ required: true,",
    `      outcome: ${outcome},`,
    `      verdicts: ${verdicts} });`,
    '    if (reason !== undefined) return { class: "withheld", reason };',
    "  }",
    '  return { class: "posted", reason: "review-gates-complete" };',
    "}",
  ].join("\n");
  const healthy = commit(repo, "use the worker outcome before parsing (#162)", {
    [classifier]: wiring("parseReviewerVerdicts", "input.outcome", "parseReviewerVerdicts(input.lines)"),
    [emitter]: [
      "export function requiredSemanticRefusal(input: {",
      "  outcome: string;",
      "  verdicts: readonly boolean[];",
      "}) {",
      '  if (input.outcome !== "success") return `required-semantic-${input.outcome}`;',
      `  if (input.verdicts.length === 0) return "${signature}";`,
      "}",
    ].join("\n"),
  });
  const parser = commit(repo, "wire another verdict parser (#163)", {
    [classifier]: wiring("parseReviewerVerdicts, parseReviewerUnable", "input.outcome", "parseReviewerUnable(input.lines)"),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, parser, [reason]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, parser, [signature]))?.sha, parser);
  const outcome = commit(repo, "miswire the worker outcome (#164)", {
    [classifier]: wiring("parseReviewerVerdicts, parseReviewerUnable", '"spawn_error"', "parseReviewerUnable(input.lines)"),
  });
  assert.equal((await findOffendingMerge(git, healthy, outcome, [reason]))?.sha, outcome);
});

test("W1-T15039 criterion 1 class: incomplete verdicts reach the transcript recorder", async (t) => {
  const repo = gitRepo({ scope: t });
  const classifierSource = (boundary: string) => [
    fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    "export function classifyReviewOutcome(input) {",
    "  const reason = requiredSemanticRefusal({ outcome: input.outcome, verdicts: input.verdict_lines });",
    '  if (reason !== undefined) return { class: "withheld", reason };',
    "}",
    "export function recordedReviewVerdictLines(lines, count) {",
    `  return lines.filter((line) => line.index ${boundary} count);`,
    "}",
  ].join("\n");
  const healthy = commit(repo, "record the last criterion as well (#167)", {
    [classifier]: classifierSource("<="),
    [emitter]: `export function requiredSemanticRefusal(input) { if (input.verdicts.length === 0) return "${signature}"; }`,
    [review]: reviewerLibrary(["core"]),
  });
  commit(repo, "add an unrelated registry entry (#168)", { [review]: reviewerLibrary(["core", "console"]) });
  const regressed = commit(repo, "drop the last criterion from the recorded transcript (#169)", {
    [classifier]: classifierSource("<"),
  });
  const { incident, reverts } = await regress(repo, healthy, regressed);
  assert.equal(incident.offending?.sha, regressed);
  assert.deepEqual(reverts, [regressed]);
});

test("W1-T15039 criterion 1 class: incomplete verdicts reach the command's recorder arguments", async (t) => {
  const repo = gitRepo({ scope: t });
  const commandSource = (limit: string) => [
    "export function runReview(replayInput, criteria, text) {",
    '  if (input.failedBeforeDispatch) return recordReplay(classifyReviewOutcome(replayInput));',
    '  replayInput = { ...replayInput, stage: "semantic",',
    "    criteria_count: criteria.length, reviewer_outcome: input.outcome,",
    `    verdict_lines: recordedReviewVerdictLines(text, ${limit}) };`,
    "  const completion = classifyReviewOutcome(replayInput);",
    "  recordReplay(completion);",
    '  if (completion.class !== "posted") log("review.semantic_incomplete", { reason: completion.reason });',
    "}",
  ].join("\n");
  const healthy = commit(repo, "record verdicts for all criteria (#171)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: [
      "export function requiredSemanticRefusal(input) {",
      '  if (input.outcome !== "success") return `required-semantic-${input.outcome}`;',
      `  if (input.verdicts.length === 0) return "${signature}";`,
      "}",
    ].join("\n"),
    [review]: reviewerLibrary(["core"]),
    [command]: commandSource("criteria.length"),
  });
  commit(repo, "add an unrelated reviewer registry entry (#172)", { [review]: reviewerLibrary(["core", "console"]) });
  const discardReplayResult = (source: string) => source.replace("recordReplay(completion);", "void recordReplay(completion);");
  const formatting = commit(repo, "discard the replay result explicitly (#221)", {
    [command]: discardReplayResult(commandSource("criteria.length")),
  });
  const regressed = commit(repo, "pass a smaller count to the command recorder (#173)", {
    [command]: discardReplayResult(commandSource("criteria.length - 1")),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, formatting, [signature]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, regressed, [signature]))?.sha, regressed);
  assert.equal(await findOffendingMerge(git, healthy, regressed, ["required-semantic-spawn_error"]), undefined);
});

test("W1-T15039 criterion 1 class: worker refusals reach the command's outcome inputs", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const runReview = (spawnFailed: boolean) => [
    "export function runReview(replayInput) {",
    `  let reviewerSpawnFailed = ${spawnFailed};`,
    "  const earlyShadow = null;",
    "  const outcome = reviewerOutcome({",
    "    spawnError: reviewerSpawnFailed,",
    "  });",
    '  replayInput = { ...replayInput, stage: "semantic", reviewer_outcome: outcome };',
    "  const completion = classifyReviewOutcome(replayInput);",
    '  if (completion.class !== "posted") log("review.semantic_incomplete", { reason: completion.reason });',
    "}",
  ].join("\n");
  const healthy = commit(repo, "start with no worker failure (#176)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: 'export function requiredSemanticRefusal(input) { return `required-semantic-${input.outcome}`; }',
    [review]: reviewerLibrary(["core"]),
    [command]: runReview(false),
  });
  const unrelated = commit(repo, "adjust independent review telemetry (#177)", {
    [command]: runReview(false).replace("earlyShadow = null", "earlyShadow = false"),
  });
  const regressed = commit(repo, "report a worker failure before dispatch (#178)", {
    [command]: runReview(true).replace("earlyShadow = null", "earlyShadow = false"),
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, unrelated, [reason]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, regressed, [reason]))?.sha, regressed);
});

test("W1-T15039 criterion 1 class: incomplete verdicts reach the command's transcript producer", async (t) => {
  const repo = gitRepo({ scope: t });
  const runReview = (transcript: string) => [
    "export function runReview(replayInput, worker) {",
    `  const reviewerFindingText = ${transcript};`,
    '  replayInput = { ...replayInput, stage: "semantic",',
    "    verdict_lines: recordedReviewVerdictLines(reviewerFindingText ?? null, 1) };",
    "  const completion = classifyReviewOutcome(replayInput);",
    '  if (completion.class !== "posted") log("review.semantic_incomplete", { reason: completion.reason });',
    "}",
  ].join("\n");
  const healthy = commit(repo, "record the worker transcript (#179)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: `export function requiredSemanticRefusal(input) { if (input.verdicts.length === 0) return "${signature}"; }`,
    [review]: reviewerLibrary(["core"]),
    [command]: runReview("workerTranscript(worker)"),
  });
  commit(repo, "change a registry entry unrelated to the transcript (#180)", { [review]: reviewerLibrary(["core", "console"]) });
  const regressed = commit(repo, "discard the successful transcript (#181)", { [command]: runReview('""') });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal((await findOffendingMerge(git, healthy, regressed, [signature]))?.sha, regressed);
});

test("W1-T15039 criterion 1 class: a transcript input follows its imported producer", async (t) => {
  const repo = gitRepo({ scope: t });
  const worker = "src/lib/worker.ts";
  const workerSource = (transcript: string, telemetry: number) => [
    `export function workerTranscript(worker) { return ${transcript}; }`,
    `export function workerTelemetry() { return ${telemetry}; }`,
    "function diskFraction(disk: { free?: number; total?: number }) { return disk.free! / disk.total!; }",
  ].join("\n");
  const healthy = commit(repo, "preserve the worker's transcript (#196)", {
    [classifier]: fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
    [emitter]: `export function requiredSemanticRefusal(input) { if (input.verdicts.length === 0) return "${signature}"; }`,
    [command]: [
      fixtureImport("workerTranscript as transcriptOf", "worker.js", ["..", "..", "lib"].join("/")),
      fixtureImport("prepareReviewer", "review.js", ["..", "..", "lib"].join("/")),
      "export function runReview(replayInput) {",
      "  const worker = prepareReviewer();",
      "  const reviewerFindingText = transcriptOf(worker);",
      '  replayInput = { ...replayInput, stage: "semantic",',
      "    verdict_lines: recordedReviewVerdictLines(reviewerFindingText, 1) };",
      "  const completion = classifyReviewOutcome(replayInput);",
      '  if (completion.class !== "posted") log("review.semantic_incomplete", { reason: completion.reason });',
      "}",
    ].join("\n"),
    [review]: 'const MANDATORY_REGISTRIES = ["core", "console"];\nexport function prepareReviewer() { return { registries: MANDATORY_REGISTRIES }; }\n',
    [worker]: workerSource("worker.text", 1),
  });
  commit(repo, "reorder registries used by adjacent worker preparation (#202)", {
    [review]: 'const MANDATORY_REGISTRIES = ["console", "core"];\nexport function prepareReviewer() { return { registries: MANDATORY_REGISTRIES }; }\n',
  });
  commit(repo, "change other worker telemetry (#197)", { [worker]: workerSource("worker.text", 2) });
  const regressed = commit(repo, "drop the transcript returned by the worker module (#198)", { [worker]: workerSource('""', 2) });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal((await findOffendingMerge(git, healthy, regressed, [signature]))?.sha, regressed);
  const unreadable = commit(repo, "break the transcript declaration syntax (#201)", { [worker]: workerSource("/", 2) });
  assert.equal((await findOffendingMerge(git, regressed, unreadable, [signature]))?.sha, unreadable);
});

test("W1-T15039 criterion 1 class: the review command traces its multiline prompt and verdict contract", async (t) => {
  const repo = gitRepo({ scope: t });
  const paths = [classifier, emitter, command, review, "src/lib/worker.ts", "src/lib/settings.ts"];
  const sources = Object.fromEntries(paths.map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  const healthy = commit(repo, "record the production reviewer sources (#269)", sources);
  const registry = commit(repo, "register another reviewer without changing the prompt (#270)", {
    [review]: sources[review] + '\nexport const promptReplayRegistry = ["core", "console"];\n',
  });
  const changedContract = sources[review].replace("  REVIEW_VERDICT <n>: PASS", "  VERDICT <n>: PASS");
  const changedCommand = sources[command].replace("reviewerVerdictContract(criteria.length);", '"";');
  assert.notEqual(changedContract, sources[review]);
  assert.notEqual(changedCommand, sources[command]);
  const contract = commit(repo, "request the wrong verdict marker (#271)", {
    [review]: changedContract + '\nexport const promptReplayRegistry = ["core", "console"];\n',
  });
  repo.git("checkout", "--detach", registry);
  const composition = commit(repo, "drop the verdict contract from the review prompt (#272)", { [command]: changedCommand });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, registry, [signature]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, contract, [signature]))?.sha, contract);
  assert.equal((await findOffendingMerge(git, healthy, composition, [signature]))?.sha, composition);
});

test("W1-T15039 criterion 1 class: a named refusal includes the guard that returns it", async (t) => {
  const reason = "downgrade-unclassified";
  const repo = gitRepo({ scope: t });
  const source = (condition: string) => [
    `export const DOWNGRADE_UNCLASSIFIED = "${reason}";`,
    "export function classifyReviewOutcome(input) {",
    `  if (${condition}) {`,
    '    return { class: "withheld", reason: DOWNGRADE_UNCLASSIFIED };',
    "  }",
    '  return { class: "posted" };',
    "}",
  ].join("\n");
  const healthy = commit(repo, "withhold on unclassified verdicts (#182)", { [classifier]: source("input.unclassified") });
  const regressed = commit(repo, "withhold classified verdicts too (#183)", { [classifier]: source("!input.unclassified") });
  assert.equal((await findOffendingMerge(async (args) => repo.git(...args), healthy, regressed, [reason]))?.sha, regressed);
});

test("W1-T15039 criterion 2 class: a zero-criteria bypass only reaches its own outcome", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const policy = (bypass: string) => [
    'export const BYPASS_OUTCOME = "not_attempted_no_criteria";',
    "export function refusal(input) {",
    "  if (!input.required) return undefined;",
    bypass,
    '  if (input.outcome !== "success") return `required-semantic-${input.outcome}`;',
    `  if (input.verdicts === undefined) return "${signature}";`,
    "  return undefined;",
    "}",
  ].join("\n");
  const healthy = commit(repo, "require a semantic outcome (#154)", {
    [classifier]: [
      fixtureImport("refusal", "required-semantic-review.js"),
      "export function classifyReviewOutcome(input) { return { reason: refusal(input) }; }",
    ].join("\n"),
    [emitter]: policy(""),
  });
  const zeroCriteriaPolicy = policy([
    "  // The floor handles a PR with nothing to review.",
    "  if (input.outcome === BYPASS_OUTCOME && input.criteriaCount === 0) return undefined;",
  ].join("\n"));
  const zeroCriteria = commit(repo, "bypass only unattempted reviews with no criteria (#155)", {
    [emitter]: zeroCriteriaPolicy,
  });
  const git = async (args: string[]) => repo.git(...args);
  assert.equal(await findOffendingMerge(git, healthy, zeroCriteria, [reason]), undefined);
  assert.equal(await findOffendingMerge(git, healthy, zeroCriteria, [signature]), undefined);
  assert.equal((await findOffendingMerge(git, healthy, zeroCriteria, ["required-semantic-not_attempted"]))?.sha, zeroCriteria);
  const spawnErrors = commit(repo, "extend the bypass to spawn errors (#156)", {
    [emitter]: zeroCriteriaPolicy.replace("not_attempted_no_criteria", "spawn_error"),
  });
  assert.equal((await findOffendingMerge(git, healthy, spawnErrors, [reason]))?.sha, spawnErrors);
});

test("W1-T15039 criterion 2 class: referencing the classifier's input type does not make run-task an emitter", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const repo = gitRepo({ scope: t });
  const roots = [
    fixtureImport("classifyReviewOutcome, type ReviewReplayInput", "lib/review-outcome-class.js"),
    "export async function runReview(input: ReviewReplayInput) { return input; }",
    "export async function reviewCommand(input: ReviewReplayInput) { return runReview(input); }",
    "export function buildFreshTreeReviewRunner() { return 1; }",
    "export function spawnRmdReviewForFreshTree() { return 2; }",
  ].join("\n");
  const healthy = commit(repo, "healthy typed review harness (#137)", {
    [classifier]: `export function classifyReviewOutcome(input) { if (input.missing) return { reason: "${reason}" }; }`,
    "src/run-task.ts": roots,
  });
  const retired = commit(repo, "stop fresh review work after retirement (#138)", {
    "src/run-task.ts": roots.replace("return input;", "if (process.env.RETIRED) return undefined; return input;"),
  });
  const { incident, reverts } = await regress(repo, healthy, retired, reason);
  assert.equal(incident.offending, null);
  assert.equal(incident.offendingUnavailable, `no merge in range reaches ${reason}`);
  assert.deepEqual(reverts, []);
});

test("W1-T15039 criterion 2 class: legacy trees do not inherit the current classifier's broad imports", async (t) => {
  const repo = gitRepo({ scope: t });
  const legacyEmitter = "src/lib/required-semantic-review.ts";
  const healthy = commit(repo, "healthy legacy reviewer (#140)", {
    [legacyEmitter]: `export function refusal() { return "${signature}"; }`,
    [review]: reviewerLibrary(["core"]),
  });
  const registry = commit(repo, "add a legacy registry entry (#141)", {
    [review]: reviewerLibrary(["core", "console"]),
  });
  const { incident, issues, reverts } = await regress(repo, healthy, registry);
  assert.equal(incident.offending, null);
  assert.equal(incident.offendingUnavailable, `no merge in range reaches ${signature}`);
  assert.ok(issues[0]?.includes(incident.offendingUnavailable));
  assert.deepEqual(reverts, []);
});

test("W1-T15039 criterion 2 class: a legacy parser's adjacent presentation edit does not reach its spawn failure", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const legacyClassifier = commit(repo, "healthy legacy parser path (#142)", {
    [classifier]: [
      fixtureImport("parseSpawn", "review.js"),
      `export function classify(input) { return { reason: parseSpawn(input) }; }`,
    ].join("\n"),
    [review]: [
      `export function parseSpawn(input) {`,
      `  if (input.semantic) {`,
      `    const failPresentation = "FAIL";`,
      `    try { return input.spawn(); } catch (error) { return "${reason}"; }`,
      `  }`,
      `  return "review-gates-complete";`,
      `}`,
    ].join("\n"),
  });
  const presentationOnly = commit(repo, "adjust fail clause presentation (#143)", {
    [review]: [
      `export function parseSpawn(input) {`,
      `  if (input.semantic) {`,
      `    const failPresentation = "FAIL (see the clause below)";`,
      `    try { return input.spawn(); } catch (error) { return "${reason}"; }`,
      `  }`,
      `  return "review-gates-complete";`,
      `}`,
    ].join("\n"),
  });
  const { incident, issues, reverts } = await regress(repo, legacyClassifier, presentationOnly, reason);
  assert.equal(incident.offending, null);
  assert.equal(incident.offendingUnavailable, `no merge in range reaches ${reason}`);
  assert.ok(issues[0]?.includes(incident.offendingUnavailable));
  assert.deepEqual(reverts, []);
});

test("W1-T15039 criterion 2 class: a no-review outcome branch does not reach a spawn-error signature", async (t) => {
  const reason = "required-semantic-spawn_error";
  const repo = gitRepo({ scope: t });
  const healthy = commit(repo, "healthy required semantic outcome path (#157)", {
    [classifier]: [
      fixtureImport("requiredSemanticRefusal", "required-semantic-review.js"),
      "export function classify(input) { return { reason: requiredSemanticRefusal(input) }; }",
    ].join("\n"),
    "src/lib/required-semantic-review.ts": [
      "export function requiredSemanticRefusal(input) {",
      "  if (!input.required || input.planOnly) return undefined;",
      '  if (input.outcome !== "success") return `required-semantic-${input.outcome}`;',
      "  return undefined;",
      "}",
    ].join("\n"),
    [review]: [
      "export function reviewerOutcome(opts) {",
      '  if (opts.spawnError) return "spawn_error";',
      '  if (!opts.attempted) return "not_attempted";',
      '  return opts.subtype ?? "unknown";',
      "}",
    ].join("\n"),
  });
  const unrelated = commit(repo, "change the no-review outcome (#158)", {
    [review]: [
      "export function reviewerOutcome(opts) {",
      '  if (opts.spawnError) return "spawn_error";',
      '  if (!opts.attempted) return "not_attempted_no_criteria";',
      '  return opts.subtype ?? "unknown";',
      "}",
    ].join("\n"),
  });
  const { incident, issues, reverts } = await regress(repo, healthy, unrelated, reason);
  assert.equal(incident.offending, null);
  assert.equal(incident.offendingUnavailable, `no merge in range reaches ${reason}`);
  assert.ok(issues[0]?.includes(incident.offendingUnavailable));
  assert.deepEqual(reverts, []);
});

test("W1-T15039: classifier-imported verdict parsing can emit the incident signature", async (t) => {
  const repo = gitRepo({ scope: t });
  const healthy = commit(repo, "healthy reviewer (#110)", {
    [classifier]: [
      fixtureImport("parseReviewerVerdicts", "review.js"),
      fixtureImport("refusal", "required-semantic-review.js"),
      "export const classifyReviewOutcome = (input) => ({ reason: refusal(parseReviewerVerdicts(input.lines, input.count)) });",
    ].join("\n"),
    [emitter]: `export function refusal(verdicts) { if (verdicts.includes(undefined)) return "${signature}"; }`,
    [review]: reviewerLibrary(["core"]),
  });
  const registry = commit(repo, "add a review registry entry (#111)", {
    [review]: reviewerLibrary(["core", "console"]),
  });
  const parser = commit(repo, "parse semantic verdict lines (#112)", {
    [review]: reviewerLibrary(["core", "console"], 'text.includes("REVIEW_VERDICT") ? Array(count).fill(true) : Array(count).fill(undefined)'),
  });
  const { incident, reverts } = await regress(repo, healthy, parser);
  assert.equal(incident.offending?.sha, parser);
  assert.equal(incident.offending?.pr, 112);
  assert.notEqual(incident.offending?.sha, registry);
  assert.deepEqual(reverts, [parser]);
});

test("W1-T15039: metadata refusal blames the command that emitted it after a registry-only change", async (t) => {
  const reason = "head-task-metadata-unavailable";
  const repo = gitRepo({ scope: t });
  const commandSource = (shadow: boolean, warn: boolean) => [
    "export function review(input) {",
    `  const shadow = ${shadow};`,
    `  if (${warn ? "!input.metadata" : "!input.metadata && input.required"}) {`,
    `    return { reason: "${reason}" };`,
    "  }",
    "  return { metadata: input.metadata, shadow };",
    "}",
  ].join("\n");
  const classify = `export function classify(input) { if (input.missing) return { reason: "${reason}" }; return parseReviewerVerdicts(input.lines, input.count); }`;
  const policySource = (multiplier: number) => [
    fixtureImport("parseReviewerVerdicts", "review.js"),
    fixtureImport("proofCount", "required-semantic-review.js"),
    classify,
    `export const shadowProofCount = () => proofCount() * ${multiplier};`,
  ].join("\n");
  const healthy = commit(repo, "healthy reviewer (#120)", {
    [classifier]: policySource(1),
    [command]: commandSource(false, false),
    [emitter]: 'export const proofCount = () => 1;\n',
    [review]: reviewerLibrary(["core"]),
  });
  commit(repo, "add a review registry entry (#121)", {
    [review]: reviewerLibrary(["core", "console"]),
  });
  commit(repo, "record shadow proof-discrimination evidence (#122)", {
    [command]: commandSource(true, false),
  });
  commit(repo, "change the separate completion policy (#123)", {
    [classifier]: policySource(2),
    [emitter]: 'export const proofCount = () => 2;\n',
  });
  const later = commit(repo, "refuse missing head task metadata (#124)", {
    [command]: commandSource(true, true),
  });
  const { incident, reverts } = await regress(repo, healthy, later, reason);
  assert.equal(incident.offending?.sha, later);
  assert.deepEqual(reverts, [later]);
});
