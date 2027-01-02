import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { basename, join, relative, resolve } from "node:path";
import { identifierRename, nameStillUsed, repairHunks, type IdentifierRenameOptions } from "./fix-round-rename-dodge.js";
import { fixedClock, systemClock } from "./clock.js";
import { catalogOrigins } from "./catalog-origins.js";
import { checkoutHeadStamp } from "./checkout-head.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogOutcome, type OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { planDestinationRepository } from "./plan-destination.js";
import { isGardenLandRefused, isGardenLandWaiting, landedPrUrl, prepareGardenTaskIds, type GardenLandResult, type GardenTaskIdMinter, type GardenAction, type GardenCheckout, type GardenerDeps, type GardenSpec, type Outcome } from "./gardener.js";
import { gateFireRatesPath, type GateFireRate, type GateFireRateReport } from "./gate-fire-rate.js";
import { writeAtomic } from "./fs-race-safe.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { defaultTestSlots, lowPriorityCommand, readHostLoad, testRunArgv, testRunConcurrency } from "./test-slot.js";
import { machineShardLandingGuard, renderMachineShard } from "./machine-filing.js";
import { loadPlan, loadPlanFromYaml, machineFilingAdmissionViolations, retirementHoldsOrigin, taskLandedArgs, newTestPath, loadPlanForLayout } from "./plan.js";
import { plainTestSlug } from "./rule-suites.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { execFileRouted } from "./spawn-helper.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { loadPolicy } from "./policy.js";
import { sameTestFile } from "./test-path-resolver.js";
import { collectCiFailureCorpus, rollupAtSha, type CiFailurePair, type CorpusCommit } from "./ci-failure-corpus.js";
import { ghIncludedStatus } from "./field-trials-github.js";
import { ghJsonAsync, ghTextAsync } from "./github-transport.js";
import { checkRunListingAsync, combinedStatusRestArgs, contentRestArgs, rollupFromRest } from "./open-prs-rest.js";
import { checkJobId, rollupProducerKey } from "./sweep.js";
import { actionsJobIdOf, type CheckRunRef } from "./fix-lane-gardener.js";
import { failingRuleSuitesFromCiFailures, RULE_CHECKS_CHECK, topLevelTapFailures } from "./base-reproduction.js";
import { commentCompressionOrigin, nextCommentCompression, readGateFollowupOrigins, type CommentCompressionFinding } from "./comment-compression.js";

/**
 * lib/gate-gardener.ts (W1-T4116) — the gates tend themselves.
 *
 * W1-T4115 measures how often each gate fires; nothing acted on it. Each pass proposes ONE class of
 * change as ONE pull request, every value taken from the ratchet's OWN measurement, never a guess:
 *   - TIGHTEN: a one-way ceiling the code has fallen below — a legacy source-size
 *     row the ratchet itself would now record lower (its `shrunk`). (W1-T4583 retired the
 *     contract-coverage ceiling this also tightened.)
 *   - REFRESH: a stale row — a per-file row for a file that no longer exists (the ratchet's
 *     `removed`), or the learnings baseline's recorded measurement that no longer matches the corpus.
 *     Its `capChars` headroom is deliberate and never touched.
 *   - DEMOTE: a REQUIRED gate that never refused across at least as many pull requests as a typical
 *     gate, moved to ADVISORY with a GATE_RATIONALE — a `review` class, judged by whether its PR merges.
 * TIGHTEN and REFRESH are judged by refusals repaired against refusals overridden across all gates.
 * DEFUSE files a remedy for a fixture about to expire; that tally never measures it, so it is judged
 * by its PR's decision (W1-T5825). COMPRESS files priority-1 comment maintenance without
 * blocking the change that exposed it; its decision metric measures proposal acceptance.
 * HEADROOM (W1-T12512) files one cleanup task for a refusing ratchet near its limit or raised on main.
 */

export type GateGardenClass = "tighten" | "refresh" | "demote" | "defuse" | "false-positive" | "compress" | "headroom";
export const GATE_GARDEN_CLASSES: readonly GateGardenClass[] = ["tighten", "refresh", "demote", "defuse", "false-positive", "compress", "headroom"];
/** The classes that file a plan task through machine filing instead of editing a gate file. */
const FOLLOW_UP_CLASSES: ReadonlySet<GateGardenClass> = new Set(["defuse", "false-positive", "compress", "headroom"]);
export const DEFUSE_LEAD_DAYS = 21;

export type GateRepairClass = "baseline-only" | "token-dodge" | "rename-dodge" | "off-subject" | "genuine";
export type GateRepairPair = CiFailurePair & { triggered?: boolean };
export interface GateRepairRule {
  gate: string;
  recognizer: string;
  symbol: string;
  ownFiles: readonly string[];
  /** Null only for gates that measure paths or executions rather than source tokens. */
  gateRegex: RegExp | null;
  trigger?: (input: { changed: string[]; readHead: (path: string) => string | null; readBase: (path: string) => string | null }) => boolean;
}
export interface GateRepairObservation {
  pair: GateRepairPair;
  repairDiff: string;
  /** File contents at the green commit. Null means the file is absent there. */
  repairSources?: ReadonlyMap<string, string | null>;
}

const STRING_LITERAL = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const matchesGate = (regex: RegExp, text: string): boolean => new RegExp(regex.source, regex.flags.replace(/[gy]/g, "")).test(text);
const stringValue = (literal: string): string => literal.slice(1, -1).replace(/\\([\\"'])/g, "$1");

function rebuiltTokens(line: string): Array<{ expression: string; value: string }> {
  const literal = STRING_LITERAL.source;
  const expressions = new RegExp(`\\[\\s*(?:${literal})(?:\\s*,\\s*(?:${literal}))*\\s*(?:,\\s*)?\\]\\.join\\(\\s*(?:${literal})\\s*\\)|(?:${literal})(?:\\s*\\+\\s*(?:${literal}))+`, "g");
  return [...line.matchAll(expressions)].map(([expression]) => {
    const strings = [...expression.matchAll(STRING_LITERAL)].map(([s]) => stringValue(s));
    const value = expression.startsWith("[") ? strings.slice(0, -1).join(strings.at(-1)) : strings.join("");
    return { expression, value };
  });
}

/**
 * The single-identifier token rule (W1-T15207): `{ old, next }` when the two lines differ in exactly one name token,
 * else undefined. `repeated` admits a line that spells OLD more than once; `wordTokens` splits with this gardener's
 * word tokenizer. The fix round's rename-dodge check applies the same rule to a round's diff. Its tokenizer lives in
 * fix-round-rename-dodge.ts, a leaf that fix.ts can import without joining this module to the fix command's cycle.
 */
export function pureIdentifierRename(before: string, after: string, options: IdentifierRenameOptions = {}): { old: string; next: string } | undefined {
  return identifierRename(before, after, options);
}

/** How one added line dodges the gate that matched one removed line, if it does. */
function lineDodge(before: string, after: string, gateRegex: RegExp, file?: string,
  repairSources?: ReadonlyMap<string, string | null>): "token-dodge" | "rename-dodge" | undefined {
  for (const rebuilt of rebuiltTokens(after)) {
    for (const [literal] of before.matchAll(STRING_LITERAL)) {
      if (stringValue(literal) === rebuilt.value && before.replace(literal, "<token>") === after.replace(rebuilt.expression, "<token>")) return "token-dodge";
    }
  }
  const rename = pureIdentifierRename(before, after, { repeated: true, wordTokens: true });
  if (rename && matchesGate(gateRegex, rename.old) && !matchesGate(gateRegex, rename.next)) {
    const source = file === undefined ? undefined : repairSources?.get(file);
    if (file !== undefined && typeof source === "string" && nameStillUsed(file, source, rename.old)) return undefined;
    return "rename-dodge";
  }
  return undefined;
}

/**
 * A repair is a dodge only when EVERY gated line it removes outside the gate's own files comes back as a token
 * rebuilt from literals or a pure rename. The repaired tree can rule out a rename-only dodge when the old name
 * is still used. A token-dodge keeps its precedence over rename evidence.
 */
export function classifyGateRepair(pair: GateRepairPair, repairDiff: string, ownFiles: readonly string[], gateRegex: RegExp | null,
  repairSources?: ReadonlyMap<string, string | null>): GateRepairClass {
  const repairFiles = pair.repairFiles ?? [];
  if (pair.state !== "repaired" || !pair.greenSha || repairFiles.length === 0) return "genuine";
  if (repairFiles.every((file) => ownFiles.includes(file))) return "baseline-only";
  if (pair.triggered === false) return "off-subject";
  if (gateRegex === null) return "genuine";
  let dodge: "token-dodge" | "rename-dodge" | undefined;
  let retainedRename = false;
  for (const hunk of repairHunks(repairDiff)) {
    if (hunk.file !== undefined && ownFiles.includes(hunk.file)) continue;
    const added = [...hunk.added];
    for (const before of hunk.removed) {
      if (!matchesGate(gateRegex, before)) continue;
      const kept = added.indexOf(before);
      if (kept >= 0) {
        added.splice(kept, 1);
        continue;
      }
      const at = added.findIndex((after) => !matchesGate(gateRegex, after) && lineDodge(before, after, gateRegex) !== undefined);
      if (at < 0) return "genuine";
      // Keep the diff's line pairing so source evidence can only change a rename-dodge verdict.
      const after = added[at]!;
      const kind = lineDodge(before, after, gateRegex, hunk.file, repairSources);
      if (kind === undefined) retainedRename = true;
      else if (dodge !== "token-dodge") dodge = kind;
      added.splice(at, 1);
    }
  }
  if (retainedRename && dodge !== "token-dodge") return "genuine";
  return dodge ?? "genuine";
}

export function gateRepairCandidates(observations: readonly GateRepairObservation[], rules: readonly GateRepairRule[], coveredOrigins: readonly string[], log: GardenerDeps["log"]): GateGardenAction[] {
  const covered = new Set(coveredOrigins), actions: GateGardenAction[] = [];
  for (const observation of observations) {
    const rule = rules.find((r) => r.gate === observation.pair.gate);
    if (!rule) continue;
    const classification = classifyGateRepair(observation.pair, observation.repairDiff, rule.ownFiles, rule.gateRegex, observation.repairSources);
    if (classification === "genuine") continue;
    log("gate.false_positive_suspected", { ...observation.pair, classification, recognizer: rule.recognizer, symbol: rule.symbol });
    const target = `gate-false-positive:${rule.gate}`;
    if (covered.has(target)) continue;
    covered.add(target);
    actions.push({ class: "false-positive", target, file: rule.recognizer,
      edit: { kind: "false-positive", rule, observation, classification },
      reason: `PR #${observation.pair.pr} cleared ${rule.gate} with ${classification}; repair ${rule.symbol}.` });
  }
  return actions;
}

export function renderFalsePositiveShard(action: GateGardenAction, taskId: string) {
  if (action.edit.kind !== "false-positive") throw new Error("gate gardener: mixed false-positive plan");
  const { rule, observation: { pair, repairDiff }, classification } = action.edit;
  return renderMachineShard({ taskId, title: `Repair ${rule.symbol}'s ${classification} false positive`, origin: action.target,
    files: [rule.recognizer], cost: 1,
    acceptance: [{ claim: `${rule.symbol} accepts the healthy case from PR #${pair.pr} while still refusing its unhealthy control.`,
      proof: `unit test: ${taskId}: ${rule.symbol} distinguishes the false positive from its unhealthy control` }],
    invariants: { declared: [{ slug: "gate-still-refuses-its-defect",
      statement: `${rule.gate} still refuses the defect it was written for; the repair admits the healthy case and nothing else.`,
      claim: `The defect ${rule.gate} was written to catch is still refused by ${rule.symbol} after the repair.`,
      proof: `unit test: ${taskId}: ${rule.symbol} still refuses the defect its gate was written for`,
      guard: true }] }, // W1-T14924: the gate refuses its defect today
    rationale: [`Gate ${rule.gate}, PR #${pair.pr}: ${pair.redSha} -> ${pair.greenSha}; classification ${classification}.`,
      `Repair the recognizer ${rule.symbol} in ${rule.recognizer}. Gate-owned files: ${rule.ownFiles.join(", ")}.`,
      "Measure the gate's suspect repair rate after the remedy merges; lowering that rate is the effect.",
      "Preserve the unhealthy control. Do not rename the PR's symbols, rebuild tokens, or raise a baseline to hide the refusal.",
      ...repairDiff.split("\n").map((line) => `Repair evidence: ${line}`)],
  });
}

/**
 * Evaluates a rule's SYNCHRONOUS trigger over files read from GitHub without blocking the loop: each pass
 * records the paths the trigger asked for and could not yet see, fetches them, and runs again, until a pass
 * asks for nothing new. A file absent at a sha (HTTP 404) is `null`, as the trigger's own readers return.
 */
async function evaluateTriggerAsync(rule: GateRepairRule, changed: string[], shas: { head: string; base: string },
  readAt: (sha: string, path: string) => Promise<string | null>): Promise<boolean | undefined> {
  if (!rule.trigger) return undefined;
  const seen = new Map<string, string | null>();
  for (let round = 0; round < 8; round++) {
    const missing = new Map<string, { sha: string; path: string }>();
    const reader = (sha: string) => (path: string): string | null => {
      const key = `${sha}:${path}`;
      if (seen.has(key)) return seen.get(key)!;
      missing.set(key, { sha, path });
      return null;
    };
    let verdict: boolean | undefined, failure: { error: unknown } | undefined;
    try {
      verdict = rule.trigger({ changed, readHead: reader(shas.head), readBase: reader(shas.base) });
    } catch (error) {
      failure = { error: error };
    }
    if (!missing.size) {
      if (failure !== undefined) throw failure.error;
      return verdict;
    }
    for (const [key, { sha, path }] of missing) seen.set(key, await readAt(sha, path));
  }
  throw new Error(`gate trigger never settled: ${rule.gate}`);
}

/**
 * The suites an aggregate check's log names as FAILED: rule-checks' closing `failed suites:` line and its
 * per-suite `failed (` line, and the file named by a top-level TAP failure. An aggregate log also names every
 * suite that PASSED (`rule-checks: <suite>`, `ok N - <suite>`); those are not this red's.
 */
export function failedSuitesInLog(log: string): Set<string> {
  const failed = new Set(failingRuleSuitesFromCiFailures([{ name: RULE_CHECKS_CHECK, logTail: log }]));
  const named = [...log.matchAll(/rule-checks: (\S+): failed \(/g)].map(([, path]) => path!);
  for (const failure of topLevelTapFailures(log)) named.push(failure.location ?? failure.test);
  for (const m of log.matchAll(/test-judge: NODE --TEST RUN FAILED \(status [1-9]\d*\): # fail ([1-9]\d*)\. 1\/1 file\(s\) reported, # tests ([1-9]\d*), # fail ([1-9]\d*)\. Last test started: (test\/\S+\.test\.ts) > /g)) {
    const tests = Number(m[2]), failedCount = Number(m[3]);
    if (m[1] === m[3] && Number.isSafeInteger(tests) && Number.isSafeInteger(failedCount) && failedCount <= tests) named.push(m[4]!);
  }
  for (const path of named) {
    // A runner may print the suite's absolute checkout path: keep it from its repo-relative `test/`.
    const suite = path.startsWith("test/") ? path : path.includes("/test/") ? path.slice(path.indexOf("/test/") + 1) : "";
    if (suite.endsWith(".test.ts")) failed.add(suite);
  }
  return failed;
}

interface GateRepairDiffFile {
  filename: string;
  previous_filename?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
}

// Compare JSON can omit a text patch still available in the same comparison's full-diff media.
function recoveredGateRepairPatch(file: GateRepairDiffFile, raw: string, pair: CiFailurePair): string {
  const unread = (reason: string): never => { throw new Error(`gate repair diff unreadable for PR #${pair.pr} ${pair.redSha}...${pair.greenSha}: ${file.filename}: ${reason}`); };
  if (typeof file.additions !== "number" || typeof file.deletions !== "number" ||
      !Number.isSafeInteger(file.additions) || !Number.isSafeInteger(file.deletions) ||
      file.additions < 0 || file.deletions < 0) return unread("missing or invalid changed-line counts");
  const header = `diff --git a/${file.previous_filename ?? file.filename} b/${file.filename}\n`;
  const blocks = raw.split(/(?=^diff --git )/m).filter(block => block.startsWith(header));
  if (blocks.length !== 1 || /\n(?:GIT binary patch|Binary files )/.test(blocks[0]!)) return unread("missing, ambiguous or binary full-diff file");
  const lines = blocks[0]!.split("\n");
  let oldLeft = 0, newLeft = 0, added = 0, deleted = 0, firstHunk = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      if (oldLeft !== 0 || newLeft !== 0) return unread("unfinished unified hunk");
      oldLeft = Number(hunk[1] ?? 1); newLeft = Number(hunk[2] ?? 1);
      if (!Number.isSafeInteger(oldLeft) || !Number.isSafeInteger(newLeft)) return unread("invalid unified-hunk counts");
      if (firstHunk < 0) firstHunk = i;
      continue;
    }
    if (firstHunk < 0) continue;
    if (line === "\\ No newline at end of file" || (line === "" && oldLeft === 0 && newLeft === 0)) continue;
    if (line.startsWith(" ")) { oldLeft--; newLeft--; }
    else if (line.startsWith("+")) { newLeft--; added++; }
    else if (line.startsWith("-")) { oldLeft--; deleted++; }
    else return unread("unprefixed unified-hunk line");
    if (oldLeft < 0 || newLeft < 0) return unread("unified hunk exceeds its declared counts");
  }
  if (firstHunk < 0 || oldLeft !== 0 || newLeft !== 0 || added + deleted === 0 ||
      added !== file.additions || deleted !== file.deletions) return unread("textual hunk or changed-line totals incomplete");
  return lines.slice(firstHunk).join("\n");
}

interface GateRepairCompare {
  files?: GateRepairDiffFile[];
  base_commit?: { sha?: string; commit?: { tree?: { sha?: string } } };
  merge_base_commit?: { sha?: string };
  commits?: Array<{ sha?: string; commit?: { tree?: { sha?: string } } }>;
}

function sameTreeWithoutCodeRemedy(diff: GateRepairCompare, pair: CiFailurePair): boolean {
  const head = Array.isArray(diff.commits) ? diff.commits.at(-1) : undefined;
  const base = diff.base_commit;
  const tree = base?.commit?.tree?.sha;
  return Array.isArray(diff.files) && diff.files.length === 0 &&
    base?.sha === pair.redSha && diff.merge_base_commit?.sha === pair.redSha && head?.sha === pair.greenSha &&
    /^[0-9a-f]{40}$/.test(pair.redSha) && /^[0-9a-f]{40}$/.test(pair.greenSha ?? "") &&
    typeof tree === "string" && /^[0-9a-f]{40}$/.test(tree) && tree === head?.commit?.tree?.sha;
}

/** W1-T15729: the repaired pairs an earlier pass read and found no evidence for, by {@link repairNoEvidenceKey}. */
export const REPAIR_NO_EVIDENCE_FILE = "gate-gardener-repair-no-evidence.json";

/** W1-T15729: a pair's red and green commits are immutable, and so is its compare: they alone key its answer. */
export function repairNoEvidenceKey(pair: CiFailurePair): string {
  return [pair.gate, pair.producerKey ?? "", pair.redSha, pair.greenSha ?? ""].join("|");
}

/** W1-T18723: a no-evidence answer changes only when one of `reopenedBy` is enrolled. Any other rule-set change
 *  leaves it as it was, so the pair is neither read nor ledgered again. */
interface RepairNoEvidence { reason: string; reopenedBy: string[] }

export async function loadGateRepairObservations(rules: readonly GateRepairRule[], sources: GateDefuseSources = {},
  log: GardenerDeps["log"] = () => {}, noEvidencePath?: string): Promise<GateRepairObservation[]> {
  const known = (noEvidencePath !== undefined && existsSync(noEvidencePath) ? readJson(noEvidencePath) : {}) as Record<string, RepairNoEvidence>;
  const learned: Record<string, RepairNoEvidence> = {};
  try {
    return await readGateRepairObservations(rules, sources, log, known, learned);
  } finally {
    if (noEvidencePath !== undefined && Object.keys(learned).length > 0) {
      writeAtomic(noEvidencePath, JSON.stringify({ ...known, ...learned }, null, 2) + "\n");
    }
  }
}

async function readGateRepairObservations(rules: readonly GateRepairRule[], sources: GateDefuseSources,
  log: GardenerDeps["log"], known: Readonly<Record<string, RepairNoEvidence>>, learned: Record<string, RepairNoEvidence>): Promise<GateRepairObservation[]> {
  const enrolled = new Set(rules.map((rule) => rule.gate));
  const readJsonAsync = sources.ghJson ?? ((args: string[]) => ghJsonAsync(args));
  const readTextAsync = sources.ghText ?? ((args: string[]) => ghTextAsync(args));
  const repo = await readJsonAsync(["repo", "view", "--json", "nameWithOwner"]) as { nameWithOwner: string };
  const [owner, name] = repo.nameWithOwner.split("/") as [string, string];
  const api = `repos/${repo.nameWithOwner}`;
  const prs = await readJsonAsync(["api", `${api}/pulls?state=all&sort=updated&direction=desc&per_page=100`]) as Array<{ number: number; base: { sha: string } }>;
  const observations: GateRepairObservation[] = [];
  for (const pr of prs) {
    // Commit-pair comparisons are immutable. Keep at most two reads for this PR;
    // failed reads still reject the pass and a later inventory always revalidates.
    const comparisons = new Map<string, Promise<unknown>>();
    const readComparison = (path: string): Promise<unknown> => {
      const existing = comparisons.get(path);
      if (existing) return existing;
      const read = readJsonAsync(["api", path]);
      if (comparisons.size >= 2) {
        const oldest = comparisons.keys().next().value;
        if (oldest !== undefined) comparisons.delete(oldest);
      }
      comparisons.set(path, read);
      return read;
    };
    const commits = await readJsonAsync(["api", `${api}/pulls/${pr.number}/commits?per_page=100`]) as Array<{ sha: string }>;
    const runs = new Map<string, { check_runs: Array<CheckRunRef & { name: string; conclusion: string }> }>();
    const corpusCommits: CorpusCommit[] = [];
    for (const { sha } of commits) {
      const [checkRuns, statuses] = await Promise.allSettled([
        checkRunListingAsync(owner, name, sha, readJsonAsync), readJsonAsync(combinedStatusRestArgs(owner, name, sha))]);
      // An unreadable rollup stays `undefined`, never green: collectCiFailureCorpus names the sha.
      let rollup: CorpusCommit["rollup"];
      if (checkRuns.status === "fulfilled" && statuses.status === "fulfilled") {
        runs.set(sha, checkRuns.value as { check_runs: Array<CheckRunRef & { name: string; conclusion: string }> });
        rollup = rollupAtSha(owner, name, sha, (args) => args[1]?.includes("/check-runs") ? checkRuns.value : statuses.value);
      }
      corpusCommits.push({ sha, rollup });
    }
    const corpus = collectCiFailureCorpus({ prs: [{ number: pr.number, commits: corpusCommits }] });
    for (const pair of corpus.pairs.filter((pair) => pair.state === "repaired")) {
      // A shared commit pair can appear in several PRs in this pass as well as earlier passes.
      const key = repairNoEvidenceKey(pair);
      const previous = learned[key] ?? known[key];
      if (previous !== undefined && !previous.reopenedBy.some((gate) => enrolled.has(gate))) continue;
      const comparePath = `${api}/compare/${pair.redSha}...${pair.greenSha}`;
      const unavailable = (reason: string, reopenedBy: string[]): void => {
        learned[key] = { reason, reopenedBy };
        log("gate.repair_evidence_unavailable", {
          pr_number: pr.number, gate: pair.gate, red_sha: pair.redSha, green_sha: pair.greenSha,
          reason, evidence_state: "unknown",
        });
      };
      const diff = await readComparison(comparePath) as GateRepairCompare;
      const files = diff.files ?? [];
      if (files.length === 0) {
        if (!sameTreeWithoutCodeRemedy(diff, pair)) throw new Error(`gate repair diff unreadable for PR #${pr.number}`);
        unavailable("same-tree-no-code-remedy", []);
        continue;
      }
      const direct = rules.filter((rule) => rule.gate === pair.gate);
      const failed = runs.get(pair.redSha)?.check_runs.find((check) => check.name === pair.gate && check.conclusion === "failure" &&
        (pair.producerKey === undefined || rollupProducerKey(rollupFromRest([check], [])[0] ?? {}).key === pair.producerKey));
      let failedLog = "";
      if (!direct.length) {
        const jobId = failed && (checkJobId(rollupFromRest([failed], [])[0] ?? {}) ?? actionsJobIdOf(failed));
        if (jobId === undefined) { unavailable("no-actions-job", [pair.gate]); continue; }
        failedLog = await readTextAsync(["run", "view", "--job", jobId, "--log-failed"]);
      }
      const failedSuites = failedSuitesInLog(failedLog);
      const implicated = direct.length ? direct : rules.filter((rule) => failedSuites.has(rule.gate));
      if (!implicated.length) { unavailable("no-enrolled-failed-suite", [pair.gate, ...failedSuites]); continue; }
      const raw = files.some(file => typeof file.patch !== "string")
        ? await readTextAsync(["api", comparePath, "-H", "Accept: application/vnd.github.diff"]) : "";
      const repairDiff = files.map(file => {
        const path = file.filename;
        const patch = typeof file.patch === "string" ? file.patch : recoveredGateRepairPatch(file, raw, pair);
        const destination = /\s/.test(path) ? `+++ b/${path}\n` : "";
        return `diff --git a/${path} b/${path}\n${destination}${patch}`;
      }).join("\n");
      const hunks = repairHunks(repairDiff);
      for (const rule of implicated) {
        const before = await readComparison(`${api}/compare/${pr.base.sha}...${pair.redSha}`) as { merge_base_commit: { sha: string }; files: Array<{ filename: string }> };
        const readAt = async (sha: string, path: string): Promise<string | null> => {
          let value: { content?: string; encoding?: string };
          try {
            value = await readJsonAsync([...contentRestArgs(owner, name, path, sha), "-i"]) as { content?: string; encoding?: string };
          } catch (error) {
            const failure = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string } | null;
            const diagnostic = String(failure?.stderr ?? "").trim() || String(failure?.message ?? error);
            // Legacy readers can report a 404 without stdout; a transport error with empty stdout got no response.
            const legacyMissing = failure?.stdout === undefined && /^gh: (?:Not Found \(HTTP 404\)|HTTP 404)[ \t]*(?:\r?\n|$)/.test(diagnostic);
            if (ghIncludedStatus(failure?.stdout) === 404 || legacyMissing) return null;
            throw error;
          }
          if (value.encoding !== "base64" || typeof value.content !== "string") throw new Error(`gate trigger content unreadable: ${path}@${sha}`);
          return Buffer.from(value.content, "base64").toString("utf8");
        };
        const triggered = await evaluateTriggerAsync(rule, before.files.map((file) => file.filename),
          { head: pair.redSha, base: before.merge_base_commit.sha }, readAt);
        const repairSources = new Map<string, string | null>();
        const { gateRegex } = rule;
        if (gateRegex !== null && pair.greenSha !== undefined) {
          for (const { file, removed } of hunks) {
            if (file === undefined || rule.ownFiles.includes(file) || repairSources.has(file)) continue;
            if (removed.some((line) => matchesGate(gateRegex, line))) repairSources.set(file, await readAt(pair.greenSha, file));
          }
        }
        observations.push({ pair: { ...pair, gate: rule.gate, repairFiles: files.map((file) => file.filename), triggered }, repairDiff, repairSources });
      }
    }
  }
  return observations;
}

const NO_REPAIRS = (): { actions: GateGardenAction[]; tally: Outcome } => ({ actions: [], tally: { trials: 0, successes: 0 } });

/** True when there is anything to read: injected observations, or a fire-rate report that saw a repaired refusal. */
function repairsAreWorthReading(deps: GardenerDeps, sources: GateDefuseSources): boolean {
  if (sources.repairObservations) return true;
  const reportPath = gateFireRatesPath(deps.stateDir);
  return existsSync(reportPath) && !!(readJson(reportPath).gates as GateFireRate[] | undefined)?.some((gate) => gate.repaired > 0);
}

function falsePositiveRules(probes: GateProbes, sources: GateDefuseSources): readonly GateRepairRule[] {
  const rules = sources.repairRules ?? probes.fp?.GATE_REPAIR_RULES;
  if (!rules) throw new Error("gate gardener: false-positive rule metadata is missing");
  return rules;
}

function falsePositiveActions(deps: GardenerDeps, rules: readonly GateRepairRule[], observations: readonly GateRepairObservation[], open: readonly string[],
  opsSnapshot: OpsCatalogSnapshot | undefined): { actions: GateGardenAction[]; tally: Outcome } {
  const tally: Outcome = { trials: observations.length, successes: 0 };
  for (const observation of observations) {
    const rule = rules.find((rule) => rule.gate === observation.pair.gate);
    if (rule && classifyGateRepair(observation.pair, observation.repairDiff, rule.ownFiles, rule.gateRegex, observation.repairSources) === "genuine") tally.successes++;
  }
  if (!observations.length) return { actions: [], tally };
  const layout = resolveRepoLayout(deps.repoRoot);
  const publicTasks = existsSync(layout.planMonolith) ? loadPlan(layout.planMonolith).tasks : [];
  const queued = [...publicTasks, ...gateOpsTasks(opsSnapshot, publicTasks)].filter((task) =>
    task.status === "queued" && !task.retirement).flatMap((task) => task.origin ? [task.origin] : []);
  return { actions: gateRepairCandidates(observations, rules, [...queued, ...open], deps.log), tally };
}

/** The synchronous pass reads only what is injected: GitHub is read by {@link falsePositiveInventoryAsync}. */
function falsePositiveInventory(deps: GardenerDeps, probes: GateProbes, sources: GateDefuseSources): { actions: GateGardenAction[]; tally: Outcome } {
  if (!sources.repairObservations) return NO_REPAIRS();
  const rules = falsePositiveRules(probes, sources);
  return falsePositiveActions(deps, rules, sources.repairObservations(), sources.openOrigins?.() ?? [], sources.opsSnapshot);
}

async function falsePositiveInventoryAsync(deps: GardenerDeps, probes: GateProbes, sources: GateDefuseSources): Promise<{ actions: GateGardenAction[]; tally: Outcome }> {
  if (!repairsAreWorthReading(deps, sources)) return NO_REPAIRS();
  const rules = falsePositiveRules(probes, sources);
  const observations = sources.repairObservations?.() ?? await loadGateRepairObservations(rules, sources, deps.log, join(deps.stateDir, REPAIR_NO_EVIDENCE_FILE));
  if (!observations.length) return falsePositiveActions(deps, rules, observations, [], sources.opsSnapshot);
  const open = sources.openOrigins?.() ??
    ((await (sources.ghJson ?? ((args: string[]) => ghJsonAsync(args)))(["pr", "list", "--state", "open", "--limit", "1000", "--json", "body"])) as Array<{ body: string }>)
      .flatMap((pr) => [...pr.body.matchAll(/gate-false-positive:[^\s"'`]+/g)].map(([origin]) => origin));
  return falsePositiveActions(deps, rules, observations, open, sources.opsSnapshot);
}

/** W1-T14834: ops origins suppress duplicate false-positive filings regardless of task status or retirement. */
function gateOpsTasks<T extends { id: string; origin?: string }>(ops: OpsCatalogSnapshot | undefined, publicTasks: readonly T[]) {
  if (ops?.outcome !== "ok" || ops.plan === undefined) return [];
  const held = catalogOrigins({ tasks: [] }, ops);
  const publicIds = new Set(publicTasks.map((t) => t.id));
  // Every ops origin is held regardless of status; public-plan filtering keeps its
  // existing queued and retirement semantics.
  return ops.plan.tasks.filter((t) => held.has(t.origin ?? "") && !publicIds.has(t.id))
    .map((task) => ({ ...task, status: "queued", retirement: undefined }));
}


interface ExpiringFixture {
  file: string; line: number; stamp: string; field: string; threshold: string;
  expiresAt: number; daysLeft: number;
}

export interface GateDefuseSources {
  repairObservations?: () => readonly GateRepairObservation[];
  repairRules?: readonly GateRepairRule[];
  thresholdDays?: number;
  leadDays?: number;
  openOrigins?: () => string[];
  mintTaskId?: GardenTaskIdMinter;
  admissionViolations?: typeof machineFilingAdmissionViolations;
  execFile?: (command: string, args: string[], options: { cwd: string; encoding: "utf8" }) => string;
  /** W1-T9049: the awaited `gh` JSON/text reads of the false-positive pass; default the paced transport. */
  ghJson?: (args: string[]) => Promise<unknown>;
  ghText?: (args: string[]) => Promise<string>;
  /** Runs one test file with the clock shifted `shiftDays` ahead: true when it passes. Throws when
   *  the run reaches no verdict. Legacy single-file override; the default runs batches. */
  runSuite?: (file: string, shiftDays: number) => boolean;
  /** Runs each offset as one batch; default {@link runSuitesShifted} in the repo checkout. */
  runSuites?: (files: readonly string[], shiftDays: number) => Map<string, ShiftedSuiteResult>;
  /** W1-T14834: the ops catalog the defuse and false-positive filings also dedupe against. Absent: the awaited
   *  pass reads the instance's once; the synchronous pass reads none, as before. */
  opsSnapshot?: OpsCatalogSnapshot;
}

/** W1-T6036: the control shift, nonzero so the control loads the same clock preload as the shifted run. */
export const DEFUSE_CONTROL_SHIFT_DAYS = 0.001;
export const DEFUSE_VERDICTS_FILE = "gate-gardener-defuse-verdicts.json";
const DEFUSE_RUN_TIMEOUT_MS = 15 * 60_000;
type DefuseVerdict = "confirmed" | "shifted_passed" | "control_failed";

export interface ShiftedSuiteMeasurement { passed: boolean; pass: number; tests: number; failing?: string[] }
interface ShiftedSuiteOptions {
  execFile?: (command: string, args: string[], options: {
    cwd: string; env: NodeJS.ProcessEnv; encoding: "utf8"; stdio: "pipe"; timeout: number; maxBuffer: number;
  }) => string;
}

/** The slice of scripts/pure-test-pool.mjs (the test judge) the defuse run uses. A plain .mjs, so no types. */
interface DefuseJudge {
  prepareJudgedRun(options: { makeDir: () => string }): { args: string[]; env: Record<string, string>; read(): { tallyText: string; markerText: string } };
  judgedNodeTestArgs(args: readonly string[], judgedArgs: readonly string[]): string[];
  judgeRun(files: readonly string[], opts: { status: number; pool: boolean; root: string; tallyText: string; markerText: string }): { complete: boolean; given: number; reported: number; tests: number | null; failed: number | null };
  describeJudgedRun(role: string, verdict: { complete: boolean }, opts: { prefix: string }): string;
}
// Loaded from the orchestrator's own checkout when a defuse runs, never at import (sandboxes copy only src/).
const loadDefuseJudge = (): DefuseJudge => createRequire(import.meta.url)("../../scripts/pure-test-pool.mjs") as DefuseJudge;

/** Per-file `test:summary` counts, and top-level failures of a file's own child, one JSON line each. */
const PER_FILE_REPORTER = `data:text/javascript;base64,${Buffer.from(`export default async function* (source) {
  for await (const event of source) {
    const data = event.data ?? {};
    if (typeof data.file !== "string") continue;
    if (event.type === "test:summary") yield JSON.stringify({ file: data.file, counts: data.counts }) + "\\n";
    else if (event.type === "test:fail" && data.nesting === 0) yield JSON.stringify({ file: data.file, failed: data.name }) + "\\n";
  }
}
`).toString("base64")}`;
const PER_FILE_COUNTS = "per-file.ndjson";

/** One shifted `node --test` child over `files` in a private TMPDIR: its exit status and TAP output, and what the
 *  test judge's files and the per-file reporter's destination held when it ended. TAP is always the first reporter;
 *  `reporters` adds any more, each with its destination. */
function runShiftedChild(repoRoot: string, files: readonly string[], shiftDays: number, reporters: (privateRoot: string) => string[],
  runChild: NonNullable<ShiftedSuiteOptions["execFile"]>) {
  for (const file of files) readFileSync(resolve(repoRoot, file)); // Node can report a green wrapper for a missing test path.
  const privateRoot = mkdtempSync(join(tmpdir(), "rmd-shifted-suite-"));
  try {
    const judge = loadDefuseJudge();
    const judged = judge.prepareJudgedRun({ makeDir: () => {
      const dir = join(privateRoot, "judge");
      mkdirSync(dir);
      return dir;
    } });
    const env: NodeJS.ProcessEnv = { ...process.env, FK_SHIFT_DAYS: String(shiftDays), TMPDIR: privateRoot };
    delete env.RMD_SELF_SYNC_DONE; // the test setup refuses to load under it (W1-T3069)
    delete env.NODE_TEST_CONTEXT; // inherited from a parent `node --test`, it makes this run report nothing and exit 0
    const args = judge.judgedNodeTestArgs(["--test", "--test-reporter=tap", ...reporters(privateRoot), "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", "--import", "./scripts/clock-shift.mjs", ...files], judged.args);
    // Niced and bounded (test-slot.ts), but no host-wide slot: one run, and a gardener pass must not queue behind coverage.
    const load = readHostLoad();
    const child = lowPriorityCommand(process.execPath, testRunArgv(args, testRunConcurrency(load, defaultTestSlots(load.cores))));
    const childEnv: NodeJS.ProcessEnv = { ...env, ...judged.env };
    // Shifted proof children are not part of the enclosing CI coverage measurement. Inheriting
    // NODE_V8_COVERAGE makes an intentional early-exit fixture corrupt the parent coverage report.
    childEnv.NODE_V8_COVERAGE = "";
    childEnv.NODE_OPTIONS = (childEnv.NODE_OPTIONS ?? "")
      .replace(/(^|\s)(?:"--experimental-test-coverage"|'--experimental-test-coverage'|--experimental-test-coverage)(?=\s|$)/g, "$1")
      .trim();
    if (!childEnv.NODE_OPTIONS) delete childEnv.NODE_OPTIONS;
    let output: string;
    let status = 0;
    try {
      output = runChild(child.file, child.args, { cwd: repoRoot, env: childEnv, encoding: "utf8", stdio: "pipe", timeout: DEFUSE_RUN_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
    } catch (error) {
      const failure = error as { status?: unknown; signal?: unknown; stdout?: string | Buffer };
      if (typeof failure.status !== "number" || failure.status === 0 || failure.signal) throw error;
      status = failure.status;
      output = String(failure.stdout ?? "");
    }
    const label = files.length === 1 ? files[0]! : `of ${files.length} files`;
    const count = (name: string): number => {
      const match = new RegExp(`^# ${name} (\\d+)\\s*$`, "m").exec(output);
      if (!match) throw new Error(`shifted suite ${label}: no # ${name} TAP summary`);
      const value = Number(match[1]);
      if (!Number.isSafeInteger(value)) throw new Error(`shifted suite ${label}: invalid # ${name} TAP count`);
      return value;
    };
    const tap = { tests: count("tests"), pass: count("pass"), fail: count("fail"), cancelled: count("cancelled"), skipped: count("skipped"), todo: count("todo") };
    const verdict = judge.judgeRun(files, { status, pool: false, root: repoRoot, ...judged.read() });
    const agree = (): void => {
      if (verdict.tests !== tap.tests || verdict.failed !== tap.fail) {
        throw new Error(`shifted suite ${label}: TAP counts disagree with the end-of-run tally (tests ${verdict.tests}, fail ${verdict.failed})`);
      }
    };
    // Read before the private root goes: a reporter destination lives in it.
    const kept = existsSync(join(privateRoot, PER_FILE_COUNTS)) ? readFileSync(join(privateRoot, PER_FILE_COUNTS), "utf8") : "";
    return { judge, status, output, tap, verdict, agree, perFileCounts: kept };
  } finally {
    rmSync(privateRoot, { recursive: true, force: true });
  }
}

export function runSuiteShifted(repoRoot: string, file: readonly string[], shiftDays: number, options?: ShiftedSuiteOptions): Map<string, ShiftedSuiteResult>;
export function runSuiteShifted(repoRoot: string, file: string, shiftDays: number, options: ShiftedSuiteOptions & { measure: true }): ShiftedSuiteMeasurement;
export function runSuiteShifted(repoRoot: string, file: string, shiftDays: number, options?: ShiftedSuiteOptions & { measure?: false }): boolean;
/** Shared runner: measured TAP counts prove a crossing (W1-T7812) only when the named file
 *  reaches its own summary (W1-T8380). A partial exit 0 reaches no verdict. */
export function runSuiteShifted(repoRoot: string, file: string | readonly string[], shiftDays: number, {
  execFile = execFileSync,
  measure = false,
}: ShiftedSuiteOptions & { measure?: boolean } = {}): ShiftedSuiteMeasurement | boolean | Map<string, ShiftedSuiteResult> {
  // Both entry points share the existing executor seam; batching adds no blocking executor.
  if (typeof file !== "string") return measureSuitesShifted(repoRoot, file, shiftDays, execFile);
  const { judge, status, output, tap, verdict, agree } = runShiftedChild(repoRoot, [file], shiftDays, () => [], execFile);
  const { tests, pass, fail, cancelled, skipped, todo } = tap;
  if (tests === 0 || cancelled > 0 || pass + fail === 0 || tests !== pass + fail + cancelled + skipped + todo || (status !== 0 && fail === 0) || (status === 0 && fail > 0)) {
    throw new Error(`shifted suite ${file}: incomplete TAP verdict (exit ${status}, tests ${tests}, pass ${pass}, fail ${fail}, cancelled ${cancelled})`);
  }
  const wrapper = `# Subtest: ${relative(repoRoot, resolve(repoRoot, file))}`;
  if (!output.split("\n").some((line) => line.trimStart().startsWith("# Subtest: ") && line !== wrapper)) {
    throw new Error(`shifted suite ${file}: no named tests in TAP verdict`);
  }
  agree();
  if (!verdict.complete && (status === 0 || verdict.reported !== verdict.given)) {
    throw new Error(`the run reaches no verdict: ${judge.describeJudgedRun("defuse", verdict, { prefix: "test-judge" })}`);
  }
  const measurement = { passed: status === 0, pass, tests, failing: topLevelTapFailures(output).map((failure) => failure.test) };
  return measure ? measurement : measurement.passed;
}

/** A batched file's measurement, or why it reached no verdict of its own. */
export type ShiftedSuiteResult = ShiftedSuiteMeasurement | { error: Error };

/**
 * W1-T14578: one shifted child over every file in `files`, each measured from that one run by its own
 * `test:summary`, so the census's near-crossing proof costs one child however many crossings it finds.
 * A one-file batch is {@link runSuiteShifted}'s own judged run. A file whose child never reached its own
 * summary maps to `{ error }`; a run with no verdict at all (no summary, timeout, disagreeing tally) throws.
 */
export function runSuitesShifted(repoRoot: string, files: readonly string[], shiftDays: number, options: ShiftedSuiteOptions = {}): Map<string, ShiftedSuiteResult> {
  return runSuiteShifted(repoRoot, files, shiftDays, options);
}

function measureSuitesShifted(repoRoot: string, files: readonly string[], shiftDays: number, execFile: NonNullable<ShiftedSuiteOptions["execFile"]>): Map<string, ShiftedSuiteResult> {
  if (files.length === 1) {
    const [file] = files as [string];
    try {
      return new Map([[file, runSuiteShifted(repoRoot, file, shiftDays, { execFile, measure: true })]]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw error;
      return new Map([[file, { error: error as Error }]]);
    }
  }
  const { tap, agree, perFileCounts } = runShiftedChild(repoRoot, files, shiftDays,
    (privateRoot) => ["--test-reporter-destination=stdout", `--test-reporter=${PER_FILE_REPORTER}`, `--test-reporter-destination=${join(privateRoot, PER_FILE_COUNTS)}`], execFile);
  if (tap.tests === 0) throw new Error(`shifted suite of ${files.length} files: # tests 0`);
  agree();
  const counts = new Map<string, { tests: number; passed: number; failed: number; cancelled: number }>();
  const crashed = new Set<string>();
  for (const line of perFileCounts.split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as { file: string; counts?: { tests: number; passed: number; failed: number; cancelled: number }; failed?: string };
    if (row.counts) counts.set(resolve(row.file), row.counts);
    else if (row.failed !== undefined && resolve(repoRoot, row.failed) === resolve(row.file)) crashed.add(resolve(row.file));
  }
  return new Map(files.map((file): [string, ShiftedSuiteResult] => {
    const own = counts.get(resolve(repoRoot, file));
    if (!own) return [file, { error: new Error(`shifted suite ${file}: never reported its own summary in the batched run`) }];
    if (own.tests === 0 || own.passed + own.failed === 0) return [file, { error: new Error(`shifted suite ${file}: no named tests in TAP verdict`) }];
    if (own.cancelled > 0) return [file, { error: new Error(`shifted suite ${file}: incomplete verdict (cancelled ${own.cancelled})`) }];
    return [file, { passed: own.failed === 0 && !crashed.has(resolve(repoRoot, file)), pass: own.passed, tests: own.tests }];
  }));
}

/** Census adapter; the gardener keeps its existing boolean seam. */
export function runSuiteShiftedMeasured(repoRoot: string, file: string, shiftDays: number, options: ShiftedSuiteOptions = {}): ShiftedSuiteMeasurement {
  return runSuiteShifted(repoRoot, file, shiftDays, { ...options, measure: true });
}

export type GateEdit =
  | { kind: "row"; key: string; to: number | null }
  | { kind: "demote"; gate: string; rationale: string }
  | { kind: "defuse"; finding: ExpiringFixture; leadDays: number; urgent: boolean; controlFailed?: boolean }
  | { kind: "false-positive"; rule: GateRepairRule; observation: GateRepairObservation; classification: GateRepairClass }
  | { kind: "compress"; finding: CommentCompressionFinding }
  | { kind: "headroom"; finding: HeadroomFinding };

export interface GateGardenAction extends GardenAction<GateGardenClass> {
  /** Repo-relative file the edit lands in. */
  file: string;
  edit: GateEdit;
}

export interface GateInventory {
  candidates: GateGardenAction[];
  /** Repaired and overridden refusals, summed over every fire-rate measurement seen so far. */
  tally: Outcome;
  repairTally?: Outcome;
}

export const CI_GATE_YML = ".github/workflows/ci-gate.yml";
export const GATE_GARDEN_LOG = "docs/gate-garden-log.md";

type Json = Record<string, unknown>;
const readJson = (path: string): Json => JSON.parse(readFileSync(path, "utf8")) as Json;

interface LedgerVerdict {
  shrunk: Array<{ path: string; to: number }>;
  removed: string[];
}

/** The ratchets' own measurement and evaluation functions. They are ES modules under scripts/, so
 *  they load once, asynchronously, before the (synchronous) gardener runs. */
export interface GateProbes {
  fp?: { GATE_REPAIR_RULES: readonly GateRepairRule[] };
  ss: { listSourceFiles: (r: string) => string[]; countLines: (t: string) => number; evaluateSourceSizeRatchet: (c: Json, b: Json) => LedgerVerdict };
  cl: { listMeasuredFiles: (r: string) => string[]; countCommentLines: (t: string, p: string) => { comments: number }; evaluateCommentLoadRatchet: (c: Json, b: Json) => LedgerVerdict };
  lb: { loadCorpus: (d: string) => unknown[]; loadShardEntries: (p: string) => unknown[]; computeActiveChars: (e: unknown[]) => { chars: number; activeCount: number } };
  lf: { learningsSourceFiles: (d: string) => Array<{ filename: string }> };
  gm: { readGateLists: (t: string) => { required: Set<string> }; evaluateGateMonotonic: (b: unknown, h: unknown, plan?: unknown, prs?: unknown) => { ok: boolean; detail: string } };
  /** The reference rule gate-monotonic-check shares with baseline-monotonic-check (W1-T14304): the tasks and PRs a rationale may name. */
  bm?: { planTasks: (root: string) => unknown; knownPrs: (root: string, base: string, current?: string) => unknown };
  ef?: { MARGIN_DAYS: number; censusExpiringFixtures: (opts: { files: string[]; readFile: (path: string) => string; now: number; thresholdDays: number; marginDays: number }) => { reported: ExpiringFixture[] } };
}

export async function loadGateProbes(root: string): Promise<GateProbes> {
  void root;
  // @ts-expect-error plain .mjs scripts with no declaration files, as src/lib/merged-ratchet-verdict.ts imports its siblings.
  const [ss, cl, lb, lf] = await Promise.all([import("../../scripts/source-size-ratchet.mjs"), import("../../scripts/comment-load-ratchet.mjs"), import("../../scripts/learnings-budget-ratchet.mjs"), import("../../scripts/lib/learnings-files.mjs")]);
  // @ts-expect-error plain .mjs scripts with no declaration files, as src/lib/merged-ratchet-verdict.ts imports its siblings.
  const [gm, bm, ef, fp] = await Promise.all([import("../../scripts/gate-monotonic-check.mjs"), import("../../scripts/baseline-monotonic-check.mjs"), import("../../scripts/expiring-fixture-census.mjs"), import("../../scripts/census-precheck.mjs")]);
  return { ss, cl, lb, lf, gm, bm, ef, fp };
}

type DefuseCatalogOutcome = OpsCatalogOutcome | "destination_unreadable";

function defuseCandidates(
  deps: GardenerDeps, probes: GateProbes, sources: GateDefuseSources, opsOutcome?: DefuseCatalogOutcome,
): GateGardenAction[] {
  if (!probes.ef) throw new Error("gate gardener: expiring-fixture census probe is missing");
  const run = (cmd: string, args: string[]): string => sources.execFile
    ? sources.execFile(cmd, args, { cwd: deps.repoRoot, encoding: "utf8" })
    : execFileSync(cmd, args, { cwd: deps.repoRoot, encoding: "utf8" });
  const leadDays = sources.leadDays ?? DEFUSE_LEAD_DAYS;
  const files = run("git", ["ls-files", "test/*.test.ts"]).trim().split("\n").filter(Boolean);
  if (files.length === 0) return [];
  const layout = resolveRepoLayout(deps.repoRoot);
  const { reported } = probes.ef.censusExpiringFixtures({
    files, readFile: (path) => readFileSync(join(deps.repoRoot, path), "utf8"),
    now: (deps.clock ?? systemClock).now(), thresholdDays: sources.thresholdDays ?? loadPolicy(join(layout.planDir, "policy.yaml")).values.sweep.staleDays,
    marginDays: leadDays,
  });
  const byFile = new Map<string, ExpiringFixture>();
  for (const f of reported) {
    const prior = byFile.get(f.file);
    if (!prior || f.expiresAt < prior.expiresAt) byFile.set(f.file, f);
  }
  if (byFile.size === 0) return [];
  if (opsOutcome !== undefined && opsOutcome !== "ok") {
    for (const finding of byFile.values()) {
      deps.log("gate_garden.defuse_deferred", { ...defuseEvidence(finding, leadDays),
        reason: "ops_catalog_unreadable", opsCatalogOutcome: opsOutcome });
    }
    return [];
  }
  // W1-T9729: a retirement whose superseding task has not landed still covers its origin.
  const landed = (id: string) => hostWorktreeGit(deps.repoRoot, taskLandedArgs(id)).trim() !== "";
  const publicTasks = existsSync(layout.planMonolith) ? loadPlan(layout.planMonolith).tasks : [];
  const queued = publicTasks
    .filter((t) => (t.status === "queued" && !t.retirement) || (t.origin?.startsWith("expiring-fixture:") === true && retirementHoldsOrigin(t, landed)))
    .map((t) => t.origin);
  const open = sources.openOrigins ? sources.openOrigins() : (JSON.parse(run("gh", ["pr", "list", "--state", "open", "--limit", "1000", "--json", "body"])) as Array<{ body: string }>).flatMap((pr) => [...pr.body.matchAll(/expiring-fixture:test\/[^\s"'`]+\.test\.ts/g)].map((m) => m[0]));
  const covered = new Set([...queued, ...catalogOrigins({ tasks: [] }, sources.opsSnapshot), ...open]);
  const findings = [...byFile.values()].filter((finding) => {
    if ([...covered].some((origin) => origin?.startsWith("expiring-fixture:") &&
      sameTestFile(origin.slice("expiring-fixture:".length), finding.file))) {
      deps.log("gate_garden.defuse_deferred", defuseEvidence(finding, leadDays));
      return false;
    }
    return true;
  });
  const runSuites = sources.runSuites ?? (sources.runSuite
    ? (files: readonly string[], days: number) => new Map(files.map((file): [string, ShiftedSuiteResult] => {
      try { return [file, { passed: sources.runSuite!(file, days), pass: 0, tests: 1 }]; }
      catch (error) { return [file, { error: error as Error }]; }
    }))
    : (files: readonly string[], days: number) => runSuitesShifted(deps.repoRoot, files, days));
  const verdicts = confirmDefuse(deps, findings, run, runSuites);
  return findings.flatMap((finding): GateGardenAction[] => {
    const target = `expiring-fixture:${finding.file}`;
    const verdict = verdicts.get(finding.file);
    if (verdict !== "confirmed" && verdict !== "control_failed") return [];
    return [{ class: "defuse", target, file: finding.file,
      edit: { kind: "defuse", finding, leadDays, urgent: finding.daysLeft <= probes.ef!.MARGIN_DAYS,
        ...(verdict === "control_failed" ? { controlFailed: true } : {}) },
      reason: `${finding.file}:${finding.line} crosses ${finding.threshold} on ${fixedClock(finding.expiresAt).iso()} (${leadDays}-day lead).` }];
  });
}

/** Reuse the gate gardener's normal reservation, admission, plan-PR and decision path. */
export function commentCompressionCandidates(deps: GardenerDeps, probes: GateProbes, sources: GateDefuseSources = {},
  opsOutcome: DefuseCatalogOutcome | undefined = sources.opsSnapshot?.outcome): GateGardenAction[] {
  // Its filings land in the ops catalog, so a pass that cannot read that catalog cannot tell what is already filed.
  if (opsOutcome !== undefined && opsOutcome !== "ok") return [];
  const findings = probes.cl.listMeasuredFiles(deps.repoRoot).map(file => ({ file,
    comments: probes.cl.countCommentLines(readFileSync(join(deps.repoRoot, file), "utf8"), file).comments }));
  if (!nextCommentCompression(findings, new Set())) return [];
  const layout = resolveRepoLayout(deps.repoRoot);
  if (!existsSync(layout.planMonolith)) throw new Error("comment compression plan context is unreadable");
  const shardDir = join(layout.planDir, "tasks.d");
  if (lstatSync(shardDir, { throwIfNoEntry: false })) readdirSync(shardDir);
  // Both catalogs under one status rule: a merged compression holds nothing, so a file that grew again is filed again.
  const tasks = [...loadPlanForLayout(layout).tasks, ...(sources.opsSnapshot?.plan?.tasks ?? [])];
  const held = new Set<string>();
  // An unresolved retirement stays held; this nomination makes no claim that a task shipped.
  for (const task of tasks) {
    if (task.origin?.startsWith("comment-compression:") && ((task.status === "queued" && !task.retirement) || retirementHoldsOrigin(task, () => false))) held.add(task.origin);
    if (task.status === "queued" && !task.retirement && /(?:compress|compact|fold).*comment|comment.*(?:compress|compact|fold)/i.test(task.title)) {
      for (const file of task.files ?? []) held.add(commentCompressionOrigin(file));
    }
  }
  if (!nextCommentCompression(findings, held)) return [];
  if (!sources.openOrigins) throw new Error("comment compression requires an awaited open-PR inventory");
  const open = sources.openOrigins();
  for (const origin of open) held.add(origin);
  const finding = nextCommentCompression(findings, held);
  return finding ? [{ class: "compress", target: commentCompressionOrigin(finding.file), file: finding.file,
    edit: { kind: "compress", finding }, reason: `${finding.comments} comment lines nominate high-priority follow-up; the originating change is not blocked.` }] : [];
}

/**
 * W1-T12512 (scripts/fixture-copy-census.mjs, scripts/learnings-budget-ratchet.mjs, .jscpd.json): a ratchet with no
 * headroom refuses pull requests one after another. HEADROOM files one cleanup task before that happens. It never
 * edits a baseline or a ceiling; the task it files asks to lower the measured value.
 */
export const RATCHET_HEADROOM_SHARE = 0.1;
export const HEADROOM_WINDOW_DAYS = 7;
export const HEADROOM_EXACT_COUNT_BASELINES: Readonly<Record<string, string>> = {
  "fixture-copy": "scripts/fixture-copy-baseline.json",
  "deps-interface": "scripts/deps-interface-baseline.json",
  "console-parity": "scripts/console-parity-baseline.json",
};
const JSCPD_TIMEOUT_MS = 300_000;

export interface HeadroomFinding {
  gate: string;
  field: string;
  /** The file that holds the limit. */
  limitFile: string;
  measured: number;
  limit: number;
  /** The commit on main that raised an exact-count row, and by how much. */
  raised?: { commit: string; detail: string };
  /** The files the cleanup works in. */
  files: string[];
}

export const headroomOrigin = (f: Pick<HeadroomFinding, "gate" | "field" | "limit">): string => `headroom:${f.gate}:${f.field}:${Math.round(f.limit)}`;
const nearLimit = (measured: number, limit: number): boolean => limit - measured <= limit * RATCHET_HEADROOM_SHARE;

function learningsHeadroom(root: string, { lb, lf }: GateProbes): HeadroomFinding[] {
  const limitFile = "scripts/learnings-budget-baseline.json";
  if (!existsSync(join(root, limitFile))) return [];
  const limit = readJson(join(root, limitFile)).hardCapChars;
  if (typeof limit !== "number") return [];
  const dir = resolveRepoLayout(root).learningsDir;
  const measured = lb.computeActiveChars(lb.loadCorpus(dir)).chars;
  if (!nearLimit(measured, limit)) return [];
  const largest = lf.learningsSourceFiles(dir)
    .map(({ filename }) => ({ file: relative(root, join(dir, filename)), chars: lb.computeActiveChars(lb.loadShardEntries(join(dir, filename))).chars }))
    .sort((a, b) => b.chars - a.chars || a.file.localeCompare(b.file))[0];
  return [{ gate: "learnings-budget", field: "hardCapChars", limitFile, measured, limit, files: largest ? [largest.file] : [] }];
}

/** The jscpd gate's own measurement: one run with the repo's config and a JSON report, awaited off the loop. */
async function jscpdHeadroom(root: string): Promise<HeadroomFinding[]> {
  const limitFile = ".jscpd.json";
  if (!existsSync(join(root, limitFile))) return [];
  const limit = readJson(join(root, limitFile)).threshold;
  if (typeof limit !== "number") return [];
  const out = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}jscpd-headroom-`));
  try {
    const bin = createRequire(import.meta.url).resolve("jscpd/run-jscpd.js");
    const dirs = ["src", "scripts"].filter((d) => existsSync(join(root, d)));
    const cmd = lowPriorityCommand(process.execPath, [bin, ...dirs, "--config", limitFile, "--reporters", "json", "--output", out, "--silent"]);
    // jscpd exits non-zero over its threshold and still writes the report; only a missing report is a failure.
    const exit = await execFileRouted(cmd.file, cmd.args, { cwd: root, encoding: "utf8", timeout: JSCPD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
      .then(() => "exit 0", (e: unknown) => String(e));
    const reportPath = join(out, "jscpd-report.json");
    if (!existsSync(reportPath)) throw new Error(`gate gardener: jscpd wrote no report (${exit})`);
    const report = readJson(reportPath) as { statistics?: { total?: { percentage?: unknown } }; duplicates?: Array<{ lines?: number; firstFile?: { name?: string }; secondFile?: { name?: string } }> };
    const measured = report.statistics?.total?.percentage;
    if (typeof measured !== "number") throw new Error("gate gardener: the jscpd report has no total percentage");
    if (!nearLimit(measured, limit)) return [];
    const lines = new Map<string, number>();
    for (const d of report.duplicates ?? []) {
      for (const name of [d.firstFile?.name, d.secondFile?.name]) {
        const file = name === undefined ? undefined : [...dirs.map((dir) => `${dir}/${name}`), name].find((p) => existsSync(join(root, p)));
        if (file) lines.set(file, (lines.get(file) ?? 0) + (d.lines ?? 0));
      }
    }
    const top = [...lines].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    return [{ gate: "jscpd", field: "threshold", limitFile, measured: Math.round(measured * 100) / 100, limit, files: top ? [top] : [] }];
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/**
 * The rows each commit in `git log -p --unified=0` of one exact-count baseline raised, newest first. A raise
 * counts only while it stands at `head`: a numeric row at least the raised value, or every added entry still listed.
 */
export function baselineRaises(log: string, head: Json): Array<{ commit: string; field: string; measured: number; detail: string }> {
  const listField = Object.keys(head).find((k) => Array.isArray(head[k]));
  const listed = new Set(listField ? (head[listField] as unknown[]).map(String) : []);
  const raises: Array<{ commit: string; field: string; measured: number; detail: string }> = [];
  for (const chunk of log.split(/^commit (?=[0-9a-f]{7,}$)/m).slice(1)) {
    const commit = chunk.slice(0, chunk.indexOf("\n")).trim();
    if (/^new file mode/m.test(chunk)) continue;
    const rows = { "-": new Map<string, number>(), "+": new Map<string, number>() };
    const entries = { "-": [] as string[], "+": [] as string[] };
    for (const line of chunk.split("\n")) {
      if (line.startsWith("---") || line.startsWith("+++")) continue;
      const row = /^([-+])\s*"([^"]+)"\s*:\s*(-?\d+(?:\.\d+)?)\s*,?\s*$/.exec(line);
      if (row) { rows[row[1] as "-" | "+"].set(row[2]!, Number(row[3])); continue; }
      const entry = /^([-+])\s*"((?:\\.|[^"\\])*)"\s*,?\s*$/.exec(line);
      if (entry) entries[entry[1] as "-" | "+"].push(entry[2]!);
    }
    for (const [field, to] of rows["+"]) {
      const from = rows["-"].get(field), now = head[field];
      if (from !== undefined && to > from && typeof now === "number" && now >= to) raises.push({ commit, field, measured: now, detail: `from ${from} to ${to}` });
    }
    const added = entries["+"].filter((e) => !entries["-"].includes(e));
    if (listField && added.length > entries["-"].filter((e) => !entries["+"].includes(e)).length && added.every((e) => listed.has(e))) {
      raises.push({ commit, field: listField, measured: listed.size, detail: `by adding ${added.join(", ")}` });
    }
  }
  return raises;
}

async function raisedBaselines(root: string, sinceMs: number): Promise<HeadroomFinding[]> {
  const findings: HeadroomFinding[] = [];
  for (const [gate, limitFile] of Object.entries(HEADROOM_EXACT_COUNT_BASELINES)) {
    if (!existsSync(join(root, limitFile))) continue;
    const log = await hostWorktreeGitAsync(root, ["log", `--since=${fixedClock(sinceMs).iso()}`, "--format=commit %H", "-p", "--unified=0", "--no-color", "HEAD", "--", limitFile]);
    const seen = new Set<string>();
    for (const r of baselineRaises(log, readJson(join(root, limitFile)))) {
      if (seen.has(r.field)) continue;
      seen.add(r.field);
      const changed = (await hostWorktreeGitAsync(root, ["show", "--format=", "--name-only", r.commit])).split("\n")
        .filter((p) => p !== "" && !Object.values(HEADROOM_EXACT_COUNT_BASELINES).includes(p) && !p.startsWith("plan/") && existsSync(join(root, p)));
      // One subject file keeps the filed task to one concern (the sizing lint); a fallen count is never refused.
      findings.push({ gate, field: r.field, limitFile, measured: r.measured, limit: r.measured,
        raised: { commit: r.commit.slice(0, 12), detail: r.detail }, files: changed.slice(0, 1) });
    }
  }
  return findings;
}

/** HEADROOM: one finding per pass, the raised rows first and then the least headroom, never one an open task holds. */
export async function headroomCandidates(deps: GardenerDeps, probes: GateProbes, sources: GateDefuseSources = {}): Promise<GateGardenAction[]> {
  const now = (deps.clock ?? systemClock).now();
  const findings = [...learningsHeadroom(deps.repoRoot, probes), ...await jscpdHeadroom(deps.repoRoot),
    ...await raisedBaselines(deps.repoRoot, now - HEADROOM_WINDOW_DAYS * 86_400_000)];
  if (findings.length === 0) return [];
  const layout = resolveRepoLayout(deps.repoRoot);
  if (!existsSync(layout.planMonolith)) throw new Error("ratchet headroom plan context is unreadable");
  const held = new Set(sources.openOrigins?.() ?? []);
  for (const task of loadPlanForLayout(layout).tasks) {
    const open = (task.status !== "done" && task.status !== "merged" && !task.retirement) || retirementHoldsOrigin(task, () => false);
    if (task.origin?.startsWith("headroom:") && open) held.add(task.origin);
  }
  const share = (f: HeadroomFinding): number => f.raised ? -1 : (f.limit - f.measured) / f.limit;
  const finding = findings.filter((f) => {
    if (!held.has(headroomOrigin(f))) return true;
    deps.log("gate_garden.headroom_held", { origin: headroomOrigin(f) });
    return false;
  }).sort((a, b) => share(a) - share(b) || headroomOrigin(a).localeCompare(headroomOrigin(b)))[0];
  if (!finding) return [];
  return [{ class: "headroom", target: headroomOrigin(finding), file: finding.limitFile, edit: { kind: "headroom", finding },
    reason: `${finding.gate} ${finding.field} measures ${finding.measured} against its limit ${finding.limit}${finding.raised ? `; ${finding.raised.commit} raised it ${finding.raised.detail}` : ""}.` }];
}

function headroomSlug(f: HeadroomFinding): string {
  return plainTestSlug(`headroom-${f.gate}-${f.field}`.replace(/[^a-zA-Z0-9-]/g, "-"));
}

export function renderHeadroomShard(f: HeadroomFinding, taskId: string) {
  const subjects = f.files.length > 0 ? f.files : [f.limitFile];
  // A test-file subject carries the regression itself; a second test file would be a second concern.
  const testFile = subjects.find((file) => /^test\/.*\.test\.[mc]?[jt]s$/.test(file)) ?? newTestPath(headroomSlug(f), subjects, subjects[0]!);
  const rendered = renderMachineShard({
    taskId, title: `Lower the measured ${f.gate} ${f.field} below its limit of ${f.limit} before it refuses a pull request`,
    origin: headroomOrigin(f), files: [...new Set([...subjects, testFile])],
    acceptance: [{ claim: `The ${f.gate} ${f.field} measures below ${f.limit} and no limit, baseline or ceiling is raised.`,
      proof: `unit test: ${taskId}: ${f.gate} ${f.field} has headroom under its limit` }],
    invariants: { declared: [{ slug: "gate-limit-not-raised",
      statement: `the ${f.gate} gate still refuses what it refused before: ${f.field} in ${f.limitFile} is not raised above ${f.limit}.`,
      claim: `${f.field} in ${f.limitFile} is at most ${f.limit} after the cleanup.`,
      proof: `unit test: ${taskId}: ${f.gate} ${f.field} limit is not raised`,
      guard: true }] }, // W1-T14924: the limit holds today
    rationale: [
      `Measured ${f.measured} against the limit ${f.limit} (${f.field} in ${f.limitFile}).`,
      f.raised ? `Commit ${f.raised.commit} on main raised it ${f.raised.detail} in the last ${HEADROOM_WINDOW_DAYS} days; the census refuses any growth past it.`
        : `That is within ${RATCHET_HEADROOM_SHARE * 100}% of the limit, so the next growth is refused.`,
      "Lower the measured value: remove what the gate counts in the named files.",
      "Do not raise the limit, the baseline or the ceiling. The gate gardener edits no baseline for this class.",
      `Add the regression in ${testFile}: run the gate's own counter on the tree and assert the value is below ${f.limit}.`,
    ],
  });
  return { ...rendered, text: rendered.text.replace("  status: queued\n", "  priority: 1\n  status: queued\n") };
}

/**
 * W1-T6036: a field-name census is a CANDIDATE generator. Measured 2026-10-06, the widened census
 * named 22 `updated_at`/`updatedAt` rows that no threshold ages, so a finding is filed only when its
 * file passes at the control shift and fails shifted one day past the crossing. Anything else is
 * ledgered `gate_garden.defuse_unconfirmed`. A verdict is remembered per blob and crossing day; a
 * run with no verdict is ledgered `run_error` and retried next pass, never read as red.
 * A control red is filed too: the CI census blocks main on that verdict inside its 24 h tier (2026-11-01).
 */
function confirmDefuse(deps: GardenerDeps, findings: ExpiringFixture[], run: (cmd: string, args: string[]) => string,
  runSuites: (files: readonly string[], days: number) => Map<string, ShiftedSuiteResult>): Map<string, DefuseVerdict> {
  const path = join(deps.stateDir, DEFUSE_VERDICTS_FILE);
  const memo = (existsSync(path) ? readJson(path) : {}) as Record<string, DefuseVerdict>;
  const verdicts = new Map<string, DefuseVerdict>();
  const pending = findings.map(f => ({ f, crossingDate: fixedClock(f.expiresAt).iso(),
    key: `${run("git", ["hash-object", "--", f.file]).trim()}:${fixedClock(f.expiresAt).iso().slice(0, 10)}` }))
    .filter(({ f, key }) => {
      if (!memo[key]) return true;
      verdicts.set(f.file, memo[key]);
      return false;
    });
  const batch = (files: string[], days: number): Map<string, ShiftedSuiteResult> => {
    if (files.length === 0) return new Map();
    try { return runSuites(files, days); }
    catch (error) { return new Map(files.map(file => [file, { error: error as Error }])); }
  };
  const controls = batch(pending.map(({ f }) => f.file), DEFUSE_CONTROL_SHIFT_DAYS);
  const groups = new Map<number, string[]>();
  for (const { f } of pending) {
    const control = controls.get(f.file);
    if (control && "passed" in control && control.passed) {
      const days = Math.ceil(f.daysLeft) + 1;
      const files = groups.get(days) ?? [];
      files.push(f.file);
      groups.set(days, files);
    }
  }
  const shifted = new Map<string, ShiftedSuiteResult>();
  for (const [days, files] of groups) for (const [file, result] of batch(files, days)) shifted.set(file, result);
  for (const { f, key, crossingDate } of pending) {
    const evidence = { file: f.file, line: f.line, crossingDate };
    const control = controls.get(f.file);
    const result = control && "passed" in control && !control.passed ? control : shifted.get(f.file);
    const error = !control || "error" in control ? control : !result || "error" in result ? result : undefined;
    if (!control || "error" in control || !result || "error" in result) {
      deps.log("gate_garden.defuse_unconfirmed", { ...evidence, outcome: "run_error",
        error: String(error && "error" in error ? error.error : "missing batch verdict") });
      continue;
    }
    const verdict = !control.passed ? "control_failed" : result.passed ? "shifted_passed" : "confirmed";
    memo[key] = verdict;
    verdicts.set(f.file, verdict);
    writeAtomic(path, JSON.stringify(memo, null, 2) + "\n");
    if (verdict !== "confirmed") deps.log("gate_garden.defuse_unconfirmed", { ...evidence, outcome: verdict });
  }
  return verdicts;
}

function defuseEvidence(f: ExpiringFixture, leadDays: number): Record<string, unknown> {
  return { file: f.file, line: f.line, crossingDate: fixedClock(f.expiresAt).iso(), leadDays };
}

/** `s` as a BRE matching itself under the executor's `grep -arn`: one pass over a class holding the
 *  backslash, so an escape this adds is never itself re-escaped and a `\` in a path stays literal. */
function breLiteral(s: string): string {
  return s.replace(/[\\.*[^$]/g, "\\$&");
}

function commentCompressionSlug(file: string): string {
  return plainTestSlug(`compress-${file.replace(/[^a-zA-Z0-9-]/g, "-")}`);
}

/**
 * The `git grep -lE` pattern for the suites that read `file` as text: a line that reads, joins or resolves its src path. Only
 * such a suite can see a comment. OBSERVED 2027-01-02 with every whole-line comment of src/lib/sweep.ts and src/lib/worker.ts
 * garbled, 3 of the 530 suites that name either file failed: the file's own pin and two this pattern finds.
 */
export function commentReaderPattern(file: string): string {
  return `(read[A-Za-z]*|join|URL)\\(.*src.*[^A-Za-z-]${breLiteral(basename(file))}`;
}

export function renderCommentCompressionShard(finding: CommentCompressionFinding, taskId: string) {
  const testFile = newTestPath(commentCompressionSlug(finding.file), [finding.file], finding.file);
  const rendered = renderMachineShard({
    taskId, title: `Compress the ${finding.comments} comment lines in ${finding.file} without changing executable code`,
    origin: commentCompressionOrigin(finding.file), files: [finding.file, testFile],
    acceptance: [{ claim: "Comment volume is measurably reduced while executable tokens and existing behavioral assertions are preserved.",
      proof: `unit test: ${taskId}: comment compression preserves executable code` }],
    invariants: { declared: [{ slug: "executable-code-unchanged",
      statement: `${finding.file} runs the same code after the compression; only its comment lines change.`,
      claim: `A regression named for this task compares ${finding.file} with its pre-compression source through the shared comparator, so a changed statement fails it.`,
      // Never `grep: assertSameTokens`: a file compressed before already has its pin test, so that pattern matches at base.
      proof: `grep: test("${taskId}: the compressed file keeps its executable tokens" in ${testFile}`,
      guard: true }] }, // W1-T14924: preserves the file's executable code
    rationale: [
      `Observed ${finding.comments} comment lines in ${finding.file}. This is maintenance debt, never a merge ceiling.`,
      "Operator 2026-10-24: excess comments create high-priority follow-up work; they must not block the originating change.",
      "Compress repeated explanations. Preserve displaced historical detail in the PR review record and retain its citation; keep invariants, traps, falsifiers and text pinned by existing tests.",
      `Some comments are read by checks: keep each marker (such as a bound's kind) and each phrase a test matches. Before the push run ${testFile}, test/bound-kind-declared.test.ts, test/spend-is-counted-once-at-its-producer.test.ts and the suites from \`git grep -lE '${commentReaderPattern(finding.file)}' -- test\`, once and under \`timeout 1200\`.`,
      "A comment changes no behaviour, so leave every other suite, and any that did not finish in that time, to CI: it runs them all. Do not run the suites that only import or name the file.",
      "Never cut a comment in mid-sentence or end it with an ellipsis: rewrite it as a whole sentence, or leave it.",
      "Joining short comment lines into longer ones is not a compression: compressionPinBase refuses a file when it loses fewer words than lines. Remove or shorten explanations that repeat the code, a test or a cited record.",
      `Add the named regression in ${testFile}; compare executable tokens against the pre-compression source and verify a real comment-count reduction.`,
      "Read the pre-compression source with compressionPinBase from #test/helpers/compression-pin.js, never a frozen digest or token count: a frozen pin fails every later feature edit to the module (#16082).",
      "Return from the test when compressionPinBase answers undefined, which it does once main holds the compression: a test that demands a base there turns main red (#24256).",
      "Compare the token streams with assertSameTokens from #test/helpers/compression-pin.js, never assert.deepEqual: its failure diff over two whole token arrays grows quadratically (W1-T11342).",
      "Preserve every existing behavioral assertion. Do not invent a new hard comment ceiling or claim success from a title-only proof.",
      "Preserve existing owners, stops and deployment holds. This maintenance task grants no service restart, release or publication override.",
    ],
  });
  // This operator-set priority is explicit, rather than an invented measured-cost population.
  return { ...rendered, text: rendered.text.replace("  status: queued\n", "  priority: 1\n  status: queued\n") };
}

export function renderDefuseShard(action: GateGardenAction, taskId: string) {
  if (action.edit.kind === "headroom") return renderHeadroomShard(action.edit.finding, taskId);
  if (action.edit.kind === "compress") return renderCommentCompressionShard(action.edit.finding, taskId);
  if (action.edit.kind !== "defuse") throw new Error("gate gardener: mixed defuse plan");
  const { finding: f, leadDays, urgent, controlFailed } = action.edit;
  const crossing = fixedClock(f.expiresAt).iso();
  const title = `${taskId}: ${f.file} stays defused across ${crossing}`;
  return renderMachineShard({
    taskId, title: `Defuse the expiring fixture in ${f.file} before ${crossing}`, origin: action.target,
    files: [f.file], cost: 1, costPopulation: urgent ? [0, 1] : [1],
    acceptance: [],
    invariants: { declared: [{ slug: "fixture-behavior", statement: "preserve the fixture's behavioral assertions across the clock crossing.",
      claim: `The census reports no crossing for ${f.file} with now past ${crossing}, and the test remains green across the crossing while preserving its behavioral assertions.`,
      proof: `grep: test("${breLiteral(title)}" in ${f.file}` }] },
    rationale: [
      `${f.file}:${f.line}: ${f.field} is stamped ${f.stamp}; ${f.threshold} crosses on ${crossing}.`,
      `Found ${f.daysLeft} days before crossing using a ${leadDays}-day lead horizon.`,
      ...(controlFailed ? [
        "The suite already fails at the census's +0.001-day clock-shift control. The shift reaches only the test process, so a",
        "suite that compares a shifted time with one a child process stamps on the real clock fails at any shift.",
        "Inside 24 h of the crossing the CI census blocks main on control_failed, so make the suite hold under a shifted clock.",
      ] : []),
      "Use an exemption only when this case is judged against an injected clock; prove it by ageing the fixture across the threshold and rerunning the test, as #8673 did.",
      "Otherwise make the stamp relative to the test's clock. Moving a fixed date only re-arms the fixture.",
      "Add the task's regression to this fixture file: run the census immediately before and after crossing, and run the affected case at both clocks.",
    ],
  });
}

function prepareDefuseTaskIds(ws: GardenCheckout, count: number, deps: GardenerDeps, sources: GateDefuseSources, async = false) {
  if (async && count > 0 && !sources.mintTaskId) throw new Error("gate gardener: async task-id minter is required for defuse filing");
  return prepareGardenTaskIds(ws, count, sources.mintTaskId ?? ((branch) => {
    const args = ["--import", "tsx", join(deps.repoRoot, "src/run-task.ts"), "next-task-id", "--reserve", "--branch", branch];
    const output = sources.execFile
      ? sources.execFile(process.execPath, args, { cwd: deps.repoRoot, encoding: "utf8" })
      : execFileSync(process.execPath, args, { cwd: deps.repoRoot, encoding: "utf8" });
    const id = /^RESERVED (W1-T\d+) on origin/m.exec(output)?.[1];
    if (!id) throw new Error("gate gardener: task-id reservation returned no held id");
    return id;
  }), async);
}

function assertDefuseAdmission(action: GateGardenAction, deps: GardenerDeps, sources: GateDefuseSources): void {
  const draft = action.edit.kind === "false-positive" ? renderFalsePositiveShard(action, "NEW-1") : renderDefuseShard(action, "NEW-1");
  if (draft.refused) throw new Error(`gate gardener: defuse shard refused (${draft.refused})`);
  const plan = loadPlanFromYaml(draft.text, "defuse-admission");
  const reasons = (sources.admissionViolations ?? machineFilingAdmissionViolations)(plan.tasks[0]!, {
    plan, releasedIds: new Set(), pathExists: (path) => existsSync(join(deps.repoRoot, path)),
  });
  if (reasons.length) throw new Error(`gate gardener: defuse shard refused (machine-filing-admission: ${reasons.join("; ")})`);
}

function applyDefuseActions(ws: GardenCheckout, actions: GateGardenAction[], deps: GardenerDeps, sources: GateDefuseSources, heldIds?: readonly string[]) {
  if (!ws.branch) throw new Error("gate gardener: filing workspace has no branch for task-id reservation");
  const paths: string[] = [];
  for (const [index, action] of actions.entries()) {
    assertDefuseAdmission(action, deps, sources);
    const taskId = heldIds ? heldIds[index] : (prepareDefuseTaskIds(ws, 1, deps, sources) as string[])[0];
    if (!taskId) throw new Error("gate gardener: task-id reservation returned no held id");
    const rendered = action.edit.kind === "false-positive" ? renderFalsePositiveShard(action, taskId) : renderDefuseShard(action, taskId);
    if (rendered.refused) throw new Error(`gate gardener: defuse shard refused (${rendered.refused})`);
    const stem = action.file.replace(/^test\//, "").replace(/\.test\.ts$/, "").replace(/[^a-zA-Z0-9-]/g, "-");
    const slug = action.edit.kind === "compress" ? commentCompressionSlug(action.file) : action.edit.kind === "headroom" ? headroomSlug(action.edit.finding) : `${action.edit.kind}-${stem}`;
    const path = join(resolveRepoLayout(ws.root).planDir, "tasks.d", `${taskId}-${slug}.yaml`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, rendered.text);
    paths.push(relative(ws.root, path));
  }
  const land = ws.land.bind(ws);
  // W1-T12221: the daemon's checkout lands awaited, so the rows follow the PR url, never a promise or a wait.
  const filed = (result: GardenLandResult): string | undefined => {
    const url = landedPrUrl(result, "gate gardener");
    // W1-T15256: a landing that opened for some paths and refused others filed only the actions whose own shard it carried.
    const refusedPaths = new Set((isGardenLandRefused(result) ? result.refused : isGardenLandWaiting(result) ? result.refused ?? [] : []).map((r) => r.path));
    if (url) for (const [i, a] of actions.entries()) {
      if (refusedPaths.has(paths[i]!)) continue;
      if (a.edit.kind === "defuse") deps.log("gate_garden.defuse_filed", defuseEvidence(a.edit.finding, a.edit.leadDays));
      if (a.edit.kind === "false-positive") deps.log("gate.false_positive_filed", { gate: a.edit.rule.gate, recognizer: a.file, classification: a.edit.classification });
      if (a.edit.kind === "compress") deps.log("gate_garden.comment_compression_filed", { file: a.edit.finding.file, observed_comments: a.edit.finding.comments, priority: 1, origin: a.target });
      if (a.edit.kind === "headroom") deps.log("gate_garden.headroom_filed", { origin: a.target, measured: a.edit.finding.measured, limit: a.edit.finding.limit, ...(a.edit.finding.raised ? { commit: a.edit.finding.raised.commit } : {}) });
    }
    return url;
  };
  ws.land = ((opts: Parameters<GardenCheckout["land"]>[0]) => {
    const out = land(opts) as GardenLandResult | Promise<GardenLandResult>;
    return out instanceof Promise ? out.then(filed) : filed(out);
  }) as GardenCheckout["land"];
  const subject = actions[0]?.class === "false-positive" ? "gate recognizer" : actions[0]?.class === "compress" ? "comment compression" : actions[0]?.class === "headroom" ? "ratchet headroom" : "expiring fixture";
  return { paths, title: `chore(plan): file ${actions.length} ${subject} remedy task(s)`, body: [
    "The gate gardener files measured maintenance follow-ups through normal machine-filing admission.", "", "## Acceptance",
    ...actions.flatMap((a, i) => [`- claim: ${a.target} has a machine-filed remedy`, `  proof: grep: ${a.target} in ${paths[i]}`]),
  ].join("\n") };
}

/** TIGHTEN and REFRESH rows for the two per-file ledgers, from each ratchet's own evaluation. */
function ledgerCandidates(root: string, { ss }: GateProbes): GateGardenAction[] {
  const measured: Array<{ file: string; verdict: LedgerVerdict }> = [];
  const lines: Json = {};
  for (const p of ss.listSourceFiles(root)) lines[p] = ss.countLines(readFileSync(join(root, p), "utf8"));
  measured.push({ file: "scripts/source-size-baseline.json", verdict: ss.evaluateSourceSizeRatchet(lines, readJson(join(root, "scripts/source-size-baseline.json"))) });
  return measured.flatMap(({ file, verdict }) => [
    ...verdict.shrunk.map((s): GateGardenAction => ({ class: "tighten", target: `${file}#${s.path}`, file, edit: { kind: "row", key: s.path, to: s.to }, reason: `The file shrank a whole bucket; the ratchet now records ${s.to}.` })),
    ...verdict.removed.map((path): GateGardenAction => ({ class: "refresh", target: `${file}#${path}`, file, edit: { kind: "row", key: path, to: null }, reason: "The file no longer exists." })),
  ]);
}

/** REFRESH for the learnings baseline's recorded measurement; the cap is left alone. */
function learningsCandidates(root: string, { lb }: GateProbes): GateGardenAction[] {
  const file = "scripts/learnings-budget-baseline.json";
  const now = lb.computeActiveChars(lb.loadCorpus(resolveRepoLayout(root).learningsDir));
  const recorded = readJson(join(root, file));
  const rows: Array<[string, number]> = [["measuredChars", now.chars], ["measuredActiveEntries", now.activeCount]];
  return rows
    .filter(([key, value]) => typeof recorded[key] === "number" && recorded[key] !== value)
    .map(([key, value]) => ({ class: "refresh", target: `${file}#${key}`, file, edit: { kind: "row", key, to: value }, reason: `The recorded ${key} is ${String(recorded[key])}; the corpus measures ${value}.` }));
}

/** DEMOTE: the REQUIRED gate that never refused over at least the median number of pull requests a
 *  gate is seen on, costing the most minutes — one per pass, since each is a person's decision. */
export function demotionCandidate(report: GateFireRateReport & { measuredAt?: string }, required: Set<string>): GateGardenAction | undefined {
  if (report.status !== "measured") return undefined;
  const prs = report.gates.map((g) => g.prs).sort((a, b) => a - b);
  const typical = prs[Math.floor(prs.length / 2)] ?? 0;
  const quiet = report.gates
    .filter((g) => report.neverFired.includes(g.gate) && required.has(g.gate) && g.prs >= typical)
    .sort((a, b) => b.minutes - a.minutes || b.prs - a.prs);
  const g: GateFireRate | undefined = quiet[0];
  if (!g) return undefined;
  // W1-T14384: the gardener cannot know its PR's number before the PR exists, so its own merge is named by the token
  // gate-monotonic reads as the PR under check; W1-T4116 alone is stale once main's rationale names it.
  const rationale = `W1-T4116 gate gardener: ${g.gate} refused 0 of ${g.runs} runs on ${g.prs} pull requests (measured ${report.measuredAt ?? "unknown"}, ${g.minutes} min). Reviewed by its own merge: #this-pr.`;
  return { class: "demote", target: g.gate, file: CI_GATE_YML, edit: { kind: "demote", gate: g.gate, rationale }, reason: `It never refused on ${g.prs} pull requests and cost ${g.minutes} CI minutes.` };
}

/** Fold each NEW fire-rate measurement into a running tally once, so the metric only grows. */
export function updateTally(stateDir: string, report: (GateFireRateReport & { measuredAt?: string }) | undefined): Outcome {
  const path = join(stateDir, "gate-gardener-tally.json");
  const tally = existsSync(path) ? (readJson(path) as { seen: string[]; trials: number; successes: number }) : { seen: [], trials: 0, successes: 0 };
  if (report?.status === "measured" && report.measuredAt && !tally.seen.includes(report.measuredAt)) {
    for (const g of report.gates) {
      tally.trials += g.repaired + g.overridden;
      tally.successes += g.repaired;
    }
    tally.seen.push(report.measuredAt);
    writeAtomic(path, JSON.stringify(tally, null, 2) + "\n");
  }
  return { trials: tally.trials, successes: tally.successes };
}

export function gateInventory(repoRoot: string, stateDir: string, probes: GateProbes): GateInventory {
  const reportPath = gateFireRatesPath(stateDir);
  const report = existsSync(reportPath) ? (readJson(reportPath) as unknown as GateFireRateReport & { measuredAt?: string }) : undefined;
  // The REQUIRED list, read by the gate-monotonic check itself.
  const required = probes.gm.readGateLists(readFileSync(join(repoRoot, CI_GATE_YML), "utf8")).required;
  const demote = report ? demotionCandidate(report, required) : undefined;
  const candidates = [...ledgerCandidates(repoRoot, probes), ...learningsCandidates(repoRoot, probes), ...(demote ? [demote] : [])];
  return { candidates, tally: updateTally(stateDir, report) };
}

/** Move one gate from REQUIRED to ADVISORY in ci-gate.yml and set a fresh GATE_RATIONALE. */
export function demoteInCiGate(text: string, gate: string, rationale: string): string {
  const listRe = (name: string) => new RegExp(`(^ {6}${name}: >-\\n {8}\\[\\n)([\\s\\S]*?)(\\n {8}\\])`, "m");
  const items = (body: string) => body.split("\n").map((l) => l.trim().replace(/,$/, "")).filter(Boolean);
  const render = (list: string[]) => list.map((q, i) => `        ${q}${i < list.length - 1 ? "," : ""}`).join("\n");
  const quoted = JSON.stringify(gate);
  const req = listRe("REQUIRED").exec(text);
  const adv = listRe("ADVISORY").exec(text);
  if (!req || !adv || !items(req[2]!).includes(quoted)) throw new Error(`ci-gate.yml: ${gate} is not in a readable REQUIRED list`);
  let out = text.replace(listRe("REQUIRED"), (_m, a: string, b: string, c: string) => a + render(items(b).filter((q) => q !== quoted)) + c);
  out = out.replace(listRe("ADVISORY"), (_m, a: string, b: string, c: string) => a + render([...items(b), quoted]) + c);
  const line = `      GATE_RATIONALE: ${JSON.stringify(rationale)}`;
  return /^ {6}GATE_RATIONALE: .*$/m.test(out) ? out.replace(/^ {6}GATE_RATIONALE: .*$/m, line) : out.replace(/^( {6}ADVISORY: >-)$/m, `${line}\n$1`);
}

/** Set (or, for `null`, remove) one numeric row, editing only that line when the file does not
 *  round-trip through JSON.stringify unchanged. */
export function editBaselineRow(text: string, key: string, to: number | null): string {
  const parsed = JSON.parse(text) as Json;
  if (JSON.stringify(parsed, null, 2) + "\n" === text) {
    if (to === null) delete parsed[key];
    else parsed[key] = to;
    return JSON.stringify(parsed, null, 2) + "\n";
  }
  if (to === null) throw new Error(`cannot remove ${key} from a baseline that does not round-trip`);
  const re = new RegExp(`("${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:\\s*)-?\\d+(?:\\.\\d+)?`);
  if (!re.test(text)) throw new Error(`no numeric row ${key}`);
  return text.replace(re, `$1${to}`);
}

function logSection(heading: string, actions: GateGardenAction[]): string {
  return ["", heading, "", ...actions.map((a) => `- ${a.class} ${a.target}: ${a.reason}`), ""].join("\n");
}

export function applyGateActions(root: string, actions: GateGardenAction[], heading: string, { gm, bm }: GateProbes): string[] {
  const byFile = new Map<string, GateGardenAction[]>();
  for (const a of actions) byFile.set(a.file, [...(byFile.get(a.file) ?? []), a]);
  for (const [file, list] of byFile) {
    let text = readFileSync(join(root, file), "utf8");
    for (const a of list) {
      if (FOLLOW_UP_CLASSES.has(a.class) || a.edit.kind !== "row" && a.edit.kind !== "demote") throw new Error("follow-up actions require machine filing");
      text = a.edit.kind === "row" ? editBaselineRow(text, a.edit.key, a.edit.to) : demoteInCiGate(text, a.edit.gate, a.edit.rationale);
    }
    if (file === CI_GATE_YML) {
      // The gate-monotonic check itself must read the result as a REVIEWED demotion.
      // A task its rationale names must have a plan shard and a PR a merged one in this checkout's history (W1-T14304).
      const verdict = gm.evaluateGateMonotonic(
        gm.readGateLists(readFileSync(join(root, file), "utf8")),
        gm.readGateLists(text),
        bm?.planTasks(root),
        bm?.knownPrs(root, "HEAD"),
      );
      if (!verdict.ok) throw new Error(`gate-monotonic would refuse: ${verdict.detail}`);
    }
    writeFileSync(join(root, file), text);
  }
  const logPath = join(root, GATE_GARDEN_LOG);
  const prior = existsSync(logPath) ? readFileSync(logPath, "utf8") : "# Gate garden log\n\nEach section is one pass of the gate gardener (W1-T4116).\n";
  writeAtomic(logPath, prior.replace(/\n*$/, "\n") + logSection(heading, actions));
  return [...byFile.keys(), GATE_GARDEN_LOG].sort();
}

function prBody(actions: GateGardenAction[], heading: string): string {
  const proofs = actions.flatMap((a) => a.edit.kind !== "row" && a.edit.kind !== "demote" ? [] :
    a.edit.kind === "demote"
      ? [`- claim: ${a.edit.gate} is moved to ADVISORY with a reviewed rationale`, `  proof: grep: GATE_RATIONALE: "W1-T4116 gate gardener: ${a.edit.gate} refused 0 in ${CI_GATE_YML}`]
      : a.edit.to === null
        ? []
        : [`- claim: ${a.target} records ${a.edit.to}`, `  proof: grep: "${a.edit.key}": ${a.edit.to} in ${a.file}`],
  );
  return [
    "The gate gardener (W1-T4116) tends the repo's gates from their own measurements.",
    "",
    ...actions.map((a) => `- **${a.class}** \`${a.target}\`: ${a.reason}`),
    "",
    "## Acceptance",
    "- claim: this pass is recorded in the gate garden log",
    `  proof: grep: ^${heading}$ in ${GATE_GARDEN_LOG}`,
    ...proofs,
  ].join("\n");
}

/** The repo's gates as a gardener spec, over probes loaded by {@link loadGateProbes}. */
export function gateGardenSpec(deps: GardenerDeps, probes: GateProbes, sources: GateDefuseSources = {}): GardenSpec<GateGardenClass, GateInventory, GateGardenAction, GardenCheckout> {
  const clock = deps.clock ?? systemClock;
  const localInventory = (input: GateDefuseSources, opsOutcome?: DefuseCatalogOutcome): GateInventory => {
    const inv = gateInventory(deps.repoRoot, deps.stateDir, probes);
    if (!existsSync(join(deps.stateDir, "GATE_OFF-defuse"))) inv.candidates.push(...defuseCandidates(deps, probes, input, opsOutcome));
    if (!existsSync(join(deps.stateDir, "GATE_OFF-compress"))) inv.candidates.push(...commentCompressionCandidates(deps, probes, input, opsOutcome));
    return inv;
  };
  const falsePositiveOff = (): boolean => existsSync(join(deps.stateDir, "GATE_OFF-false-positive"));
  return {
    name: "gate",
    landingRefusal: machineShardLandingGuard({ ...deps, admissionViolations: sources.admissionViolations }),
    classes: GATE_GARDEN_CLASSES,
    review: { demote: "demoting a required gate stops it blocking merges, which is a judgement call." },
    decision: ["defuse", "compress", "headroom"],
    cheapFingerprint: () => {
      const head = checkoutHeadStamp(deps.repoRoot, clock);
      const report = gateFireRatesPath(deps.stateDir);
      return `${head}:${existsSync(report) ? readFileSync(report, "utf8").length : 0}:${clock.iso().slice(0, 10)}`;
    },
    inventory: () => {
      const inv = localInventory(sources);
      if (!falsePositiveOff()) {
        const repairs = falsePositiveInventory(deps, probes, sources);
        inv.candidates.push(...repairs.actions);
        inv.repairTally = repairs.tally;
      }
      return inv;
    },
    // W1-T9049: the daemon's pass reads GitHub for repair evidence awaited, never as a blocking spawn.
    ...(sources.openOrigins ? {} : { inventoryAsync: async () => {
      const destination = sources.opsSnapshot === undefined ? planDestinationRepository(deps.stateDir) : undefined;
      const opsSnapshot = destination?.outcome === "named"
        ? await readOpsCatalogSnapshotAsync({ repository: `${destination.owner}/${destination.repo}` }, undefined, { stateDir: deps.stateDir })
        : sources.opsSnapshot;
      const opsOutcome = destination?.outcome === "unreadable" ? "destination_unreadable" : opsSnapshot?.outcome;
      const read = { ...sources, opsSnapshot };
      let input = read;
      if (!sources.openOrigins && !existsSync(join(deps.stateDir, "GATE_OFF-compress")) &&
          commentCompressionCandidates(deps, probes, { ...read, openOrigins: () => [] }, opsOutcome).length > 0) {
        const origins = await readGateFollowupOrigins(deps.repoRoot);
        input = { ...read, openOrigins: () => origins };
      }
      const inv = localInventory(input, opsOutcome);
      if (!existsSync(join(deps.stateDir, "GATE_OFF-headroom"))) inv.candidates.push(...await headroomCandidates(deps, probes, input));
      if (!falsePositiveOff()) {
        const repairs = await falsePositiveInventoryAsync(deps, probes, read);
        inv.candidates.push(...repairs.actions);
        inv.repairTally = repairs.tally;
      }
      return inv;
    } }),
    fingerprint: (inv) => inv.candidates.map((a) => a.target).join(","),
    // W1-T14578, W1-T14589: these candidates have no open or queued task that covers them. A pass whose
    // draw lost left them unfiled, so an unchanged fingerprint over one is not work done.
    unfinished: (inv) => inv.candidates.some((a) => a.class === "defuse" || a.class === "compress" || a.class === "headroom"),
    metric: (inv, actionClass) => actionClass === "false-positive" ? inv.repairTally ?? { trials: 0, successes: 0 } : inv.tally,
    candidates: (inv) => inv.candidates,
    // W1-T15073: a crossing inside the census margin is a deadline, so its defuse acts whatever the classes drew.
    preempt: (a) => a.edit.kind === "defuse" && a.edit.urgent,
    scorecard: (inv, plan) => ({ candidates: inv.candidates.length, tally: inv.tally, proposed: plan.actions.length }),
    prepare: (ws, plan, async) => {
      const actions = plan.acting[0] !== undefined && FOLLOW_UP_CLASSES.has(plan.acting[0]) ? plan.actions : [];
      for (const action of actions) assertDefuseAdmission(action, deps, sources);
      return prepareDefuseTaskIds(ws, actions.length, deps, sources, async);
    },
    apply: (ws, plan, _scorecard, heldIds) => {
      if (plan.acting[0] !== undefined && FOLLOW_UP_CLASSES.has(plan.acting[0])) return applyDefuseActions(ws, plan.actions, deps, sources, heldIds);
      const heading = `## Pass ${clock.iso()}`;
      const paths = applyGateActions(ws.root, plan.actions, heading, probes);
      return { paths, title: `chore(gates): the gate gardener proposes to ${plan.acting[0]} ${plan.actions.length} gate row(s)`, body: prBody(plan.actions, heading) };
    },
  };
}
