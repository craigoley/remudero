#!/usr/bin/env node
// W1-T3220 - A ci.yml SKIP GUARD CAN FIRE UNCONDITIONALLY AND EVERY CHECK STAYS GREEN.
//
// ci.yml's skip guards decide whether a required check does its work or returns success having
// done nothing. That is the vacuous-pass family, in the one place where the detector itself is
// what goes quiet. MEASURED 2026-09-08 on #4733: mutating the `ci` job's new source-skip guard to
// a constant-true condition left all 54 assertions across test/workflow-single-suite-run.test.ts,
// test/push-ci-on-main.test.ts and test/fast-lane-classifier.test.ts GREEN - while that mutant
// leaves a push to main with no test run at all, because coverage-ratchet is PR-only (W1-T1033).
//
// Nothing else covers this. `stryker.conf.json`'s `mutate` list is exactly ["src/lib/classify.ts"]
// and Stryker mutates JavaScript, not shell inside YAML. The assertion-discrimination gate does
// not help either: these assertions are real, they simply only test one branch.
//
// WHAT IT DOES. For each skip-shaped guard, rewrite THAT LINE ONLY so the skip always fires, run
// the suites that read ci.yml, and require at least one to fail. A guard no test can distinguish
// is UNCOVERED.
//
// USAGE:
//   node scripts/workflow-guard-mutation-ratchet.mjs            # gate: non-baselined guards must be COVERED
//   node scripts/workflow-guard-mutation-ratchet.mjs --all      # measure every guard, report only, exit 0
//   node scripts/workflow-guard-mutation-ratchet.mjs --list     # enumerate the guards and exit
//   node scripts/workflow-guard-mutation-ratchet.mjs --seed     # record every currently-UNCOVERED guard
//   node scripts/workflow-guard-mutation-ratchet.mjs --base <ref>  # judge inherited-vs-caused against <ref> (default origin/main)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "@swc/core";
// W1-T3703: reuses comment-load-ratchet's own caused-vs-inherited rule (see
// splitCoverageViolations below) rather than restating it, the way W1-T3701 reused it for
// repo-layout's house-literal counts.
import { splitBaseInheritedViolations as splitCommentLoadViolations } from "./comment-load-ratchet.mjs";
import { gitOrThrow } from "./lib/git.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(REPO_ROOT, "scripts", "workflow-guard-mutation-baseline.json");

/** Scope reclamation to this checkout; live owners keep their copies (W1-T5828). */
export function scratchPrefix(root) {
  return `rmd-workflow-mutant-${createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 16)}-`;
}

export function createScratchCopy(root = REPO_ROOT, suites = [], parent = tmpdir()) {
  parent = realpathSync(parent);
  const prefix = scratchPrefix(root);
  const git = (args) => gitOrThrow(args, { cwd: root });
  const remove = (dir) => {
    const checkout = join(dir, "checkout");
    const registered = git(["worktree", "list", "--porcelain"]).split("\n").includes(`worktree ${checkout}`);
    if (registered) git(["worktree", "remove", "--force", checkout]);
    rmSync(dir, { recursive: true, force: true });
  };
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const owner = /^(\d+)-/.exec(entry.name.slice(prefix.length));
    if (!owner) continue;
    try {
      process.kill(Number(owner[1]), 0);
    } catch (error) {
      if (error.code === "ESRCH") remove(join(parent, entry.name));
      else if (error.code !== "EPERM") throw error;
    }
  }
  const dir = mkdtempSync(join(parent, `rmd-workflow-mutant-${prefix.slice("rmd-workflow-mutant-".length)}${process.pid}-`));
  const checkout = join(dir, "checkout");
  const cleanup = () => remove(dir);
  try {
    git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--quiet", "--detach", checkout, "HEAD"]);
    const changedTests = [
      ...git(["diff", "--name-only", "-z", "HEAD", "--", "test/"]).split("\0"),
      ...git(["ls-files", "-z", "--others", "--exclude-standard", "--", "test/"]).split("\0"),
    ].filter(Boolean);
    for (const path of new Set([".github/workflows/ci.yml", "scripts/workflow-guard-mutation-ratchet.mjs", ...suites, ...changedTests])) {
      const from = join(root, path);
      const to = join(checkout, path);
      if (existsSync(from)) {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      } else rmSync(to, { force: true });
    }
    symlinkSync(realpathSync(join(root, "node_modules")), join(checkout, "node_modules"), "dir");
    return { root: checkout, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function withScratchCopy(root, suites, fn, parent = tmpdir()) {
  const scratch = createScratchCopy(root, suites, parent);
  process.once("exit", scratch.cleanup);
  try {
    return fn(scratch.root);
  } finally {
    process.removeListener("exit", scratch.cleanup);
    scratch.cleanup();
  }
}
/** Excluded from the corpus - see {@link ciReadingSuites}. */
export const OWN_SUITE = "test/a-ci-skip-guard-can-fire-unconditionally.test.ts";
const LINKED_GUARD_SUITE = "test/a-skip-guard-reached-through-a-class-variable-is-enumerated.test.ts";

// Keep the direct-exit window; W1-T5829 also follows assignments to later skip readers in a step.
const EXIT_LOOKAHEAD_LINES = 8;
const IF_FORM = /^(\s*)if (.+); then\s*$/;
const OR_FORM = /^(\s*)(\[ .+ \]) \|\| (\{.*)$/;
const CASE_FORM = /^(\s*)case (.+) in\s*$/;

function blockEnd(lines, start, limit, closing) {
  let depth = 1;
  const closer = new RegExp(`^\\s*${closing}\\b`);
  for (let i = start + 1; i < limit; i += 1) {
    const opens = closing === "fi" ? IF_FORM.test(lines[i]) || /^\s*if .*\\\s*$/.test(lines[i]) : CASE_FORM.test(lines[i]);
    if (opens) depth += 1;
    if (closer.test(lines[i])) depth -= 1;
    if (depth === 0) return i;
  }
  return limit;
}

function skipCasePattern(lines, start, end) {
  let armIndent;
  let pattern;
  for (let i = start + 1; i < end; i += 1) {
    const arm = /^(\s*)\(?([^()]+)\)\s*(.*)$/.exec(lines[i]);
    if (arm && (armIndent === undefined || arm[1] === armIndent)) {
      armIndent = arm[1];
      pattern = arm[2].trim().split("|")[0];
      if (/\bexit 0\b/.test(arm[3])) return pattern;
      if (arm[3].includes(";;")) pattern = undefined;
    } else if (pattern !== undefined) {
      if (/\bexit 0\b/.test(lines[i])) return pattern;
      if (lines[i].includes(";;")) pattern = undefined;
    }
  }
  return undefined;
}

function variableReads(line) {
  return [...line.matchAll(/\$(?:\{([A-Za-z_]\w*)(?:[^}]*)\}|([A-Za-z_]\w*))/g)].map((match) => match[1] ?? match[2]);
}

/**
 * ENUMERATED FROM THE TREE, NEVER FROM A LIST - the constraint W1-T2680 and W1-T2521 already
 * impose. A guard added in the same commit is mutated by the run that adds it; a frozen list of
 * twelve rots on the next PR that touches the workflow, which is exactly when this matters.
 */
export function enumerateSkipGuards(text) {
  const lines = text.split("\n");
  const candidates = [];
  const seenPerJob = new Map();
  let job = "(top level)";
  let step = 0;
  let stepEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const jobHeader = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(line);
    if (jobHeader) job = jobHeader[1];
    const run = /^(\s*)(?:-\s+)?run:\s*[|>]/.exec(line);
    if (run) {
      step = i + 1;
      stepEnd = lines.findIndex((next, index) => index > i && next.trim() && /^\s*/.exec(next)[0].length <= run[1].length);
      if (stepEnd === -1) stepEnd = lines.length;
    }
    const form = IF_FORM.test(line) ? "if" : OR_FORM.test(line) ? "or" : CASE_FORM.test(line) ? "case" : undefined;
    if (form === undefined) continue;
    const end = form === "or" ? i + 1 : blockEnd(lines, i, stepEnd, form === "case" ? "esac" : "fi");
    const skipPattern = form === "case" ? skipCasePattern(lines, i, end) : undefined;
    const direct = form === "case" ? skipPattern !== undefined : /\bexit 0\b/.test(lines.slice(i,
      Math.min(i + EXIT_LOOKAHEAD_LINES, form === "if" ? end + 1 : stepEnd, stepEnd)).join("\n"));
    const assignments = form === "if"
      ? lines.slice(i + 1, end).flatMap((bodyLine) => /^\s*(?:export\s+)?([A-Za-z_]\w*)=/.exec(bodyLine)?.[1] ?? [])
      : [];
    candidates.push({ job, step, line: i + 1, text: line, form, skipPattern, assignments, reads: variableReads(line), skip: direct });
  }
  for (const candidate of [...candidates].reverse()) {
    if (candidate.form === "if" && !candidate.skip) {
      candidate.skip = candidates.some((reader) => reader.skip && reader.job === candidate.job && reader.step === candidate.step &&
        reader.line > candidate.line && candidate.assignments.some((variable) => reader.reads.includes(variable)));
    }
  }
  const guards = [];
  for (const candidate of candidates.filter((guard) => guard.skip)) {
    const { job, line, text, form, skipPattern } = candidate;
    const trimmed = text.trim();
    const nth = (seenPerJob.get(`${job} ${trimmed}`) ?? 0) + 1;
    seenPerJob.set(`${job} ${trimmed}`, nth);
    // The key is job + text + occurrence, never the line number: a guard added above this one
    // shifts every index below it, and a baseline keyed on indexes would silently re-point at a
    // different guard rather than failing.
    guards.push({ key: `${job}#${nth}: ${trimmed}`, job, line, text, form, ...(form === "case" ? { skipPattern } : {}) });
  }
  return guards;
}

/**
 * MUTATE BY LINE INDEX, NEVER BY STRING REPLACE. This is the falsifier's own trap and it fired
 * during the session that filed this task: `[ -n "${GITHUB_BASE_REF}" ]` occurs THREE times in
 * ci.yml, a replace-first mutation hit line 131 instead of line 205, reddened an unrelated
 * fast-lane case, and left the guard under test untouched - so a new test appeared to survive a
 * falsifier it had never been given. Same shape as this repo's whole-file lcov-edit trap.
 *
 * Force an `if` condition true, an `[ .. ] || { .. }` test false, or a case's exit-zero arm.
 */
export function mutateGuardLine(text, guard) {
  const before = text.split("\n");
  const lines = [...before];
  const original = lines[guard.line - 1];
  if (original !== guard.text) {
    throw new Error(`line ${guard.line} is not the guard it was enumerated as: ${JSON.stringify(original)}`);
  }
  const ifMatch = IF_FORM.exec(original);
  const orMatch = OR_FORM.exec(original);
  const caseMatch = CASE_FORM.exec(original);
  const quotedPattern = caseMatch && /^(['"])(.*)\1$/.exec(guard.skipPattern);
  const caseValue = caseMatch && (quotedPattern ? quotedPattern[2] : guard.skipPattern
    .replace(/\[([!^]?)([^\]]+)\]/g, (_match, negated, chars) => negated
      ? [..."abcdefghijklmnopqrstuvwxyz0123456789"].find((char) => !new RegExp(`^[${chars}]$`).test(char))
      : chars[0]));
  lines[guard.line - 1] = ifMatch
    ? `${ifMatch[1]}if [ "1" = "1" ]; then`
    : caseMatch ? `${caseMatch[1]}case '${caseValue.replace(/'/g, "'\\''")}' in`
      : `${orMatch[1]}[ "1" = "0" ] || ${orMatch[3]}`;
  const changed = lines.flatMap((l, i) => (l === before[i] ? [] : [i + 1]));
  if (changed.length !== 1 || changed[0] !== guard.line) {
    throw new Error(`refusing a mutant that touched line(s) ${changed.join(", ")} rather than only ${guard.line}`);
  }
  return lines.join("\n");
}

/**
 * The suites that READ the workflow - enumerated the same way, so a suite added tomorrow runs.
 *
 * THIS RATCHET'S OWN SUITE IS EXCLUDED, and the reason generalises. It asserts the guard
 * INVENTORY - that every baselined key still exists in ci.yml - so it fails under ANY mutation of
 * any guard, including a correct edit. Left in, it "distinguishes" every mutant without testing
 * one behaviour: MEASURED, a re-seed with it in the corpus read 14 covered / 2 uncovered where the
 * honest figure was 5 / 11. That is the general hazard - a purely STRUCTURAL suite over ci.yml's
 * text reacts to the edit, not to what the guard does - and it is stated here rather than
 * detected, because both inventory suites have this property.
 *
 * `--untracked` IS LOAD-BEARING, not tidiness. `git grep` reads the index, so a suite added in the
 * very commit that adds a guard is INVISIBLE to it until staged - and this check's whole job is to
 * ask whether the new guard is covered, usually by that same new suite. MEASURED while building
 * this: an unstaged file carrying the search string read 35 without the flag and 36 with it. An
 * under-counted corpus reports UNCOVERED for want of a reader, not for want of coverage, which is
 * the "a zero is not a measurement" law this repo already carries.
 */
export function ciReadingSuites(root = REPO_ROOT) {
  const out = execFileSync("git", ["-C", root, "grep", "-l", "--untracked", "--", "workflows/ci.yml", "test/"], {
    encoding: "utf8",
  });
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.endsWith(".test.ts") && l !== OWN_SUITE && l !== LINKED_GUARD_SUITE)
    .filter((suite) => {
      const text = readSuiteText(join(root, suite));
      return text !== undefined && readsCi(text, suite);
    });
}

/** A suite git grep listed can be gone by the read: a concurrent suite's untracked probe (W1-T3220) is removed in
 * its own `finally`. A vanished file reads nothing, so it is not a reader; any other read error still throws. */
function readSuiteText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Follow path expressions and same-file helper arguments to reads, never stringified fixtures.
 * Paths are resolved in a symbolic checkout so a read under a temporary fixture is not a reader
 * of the workflow being mutated. SWC binding contexts keep a helper parameter distinct from a
 * same-named constant in another scope. */
function readsCi(text, suite) {
  const tree = parseSync(text, { syntax: "typescript" });
  const checkout = "/__workflow_corpus__";
  const target = join(checkout, ".github/workflows/ci.yml");
  const bindings = new Map();
  const helpers = new Map();
  const key = (node) => `${node.ctxt}:${node.value}`;
  const name = (node) => node?.type === "Identifier" ? node.value : node?.property?.value;
  const walk = (node, visit) => {
    if (!node || typeof node !== "object") return;
    if (node.type && visit(node) === false) return;
    for (const [field, child] of Object.entries(node)) {
      if (field === "span") continue;
      if (Array.isArray(child)) child.forEach((part) => walk(part, visit));
      else if (child && typeof child === "object") walk(child, visit);
    }
  };
  walk(tree, (node) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
      bindings.set(key(node.id), node.init);
      if (["ArrowFunctionExpression", "FunctionExpression"].includes(node.init.type)) helpers.set(key(node.id), node.init);
    }
    if (node.type === "FunctionDeclaration") helpers.set(key(node.identifier), node);
    if (node.type === "ImportDeclaration" && /(?:^#test\/helpers\/repo-root\.js$|\/helpers\/repo-root\.js$)/.test(node.source.value)) {
      for (const spec of node.specifiers) {
        if ((spec.imported?.value ?? spec.local.value) === "REPO_ROOT") bindings.set(key(spec.local), { type: "StringLiteral", value: checkout });
      }
    }
  });
  const value = (node, env, seen = new Set()) => {
    if (!node) return undefined;
    if (node.type === "StringLiteral") return node.value;
    if (node.type === "ArrayExpression") return node.elements.flatMap((item) => {
      const part = value(item?.expression, env, seen);
      return item?.spread && Array.isArray(part) ? part : [part];
    });
    if (node.type === "ObjectExpression") return Object.fromEntries(node.properties
      .filter((prop) => prop.type === "KeyValueProperty").map((prop) => [prop.key.value, value(prop.value, env, seen)]));
    if (node.type === "Identifier") {
      const id = key(node);
      if (env.has(id)) return env.get(id);
      if (seen.has(id)) return undefined;
      return value(bindings.get(id), env, new Set([...seen, id]));
    }
    if (["TsAsExpression", "TsNonNullExpression", "ParenthesisExpression", "AwaitExpression"].includes(node.type)) return value(node.expression ?? node.argument, env, seen);
    if (node.type === "MemberExpression") {
      if (node.object?.type === "MetaProperty") return name(node) === "dirname" ? dirname(join(checkout, suite)) : join(checkout, suite);
      return value(node.object, env, seen)?.[name(node)];
    }
    if (node.type === "TemplateLiteral") {
      const parts = node.expressions.map((expr) => value(expr, env, seen));
      if (parts.some((part) => part === undefined)) return undefined;
      return node.quasis.map((part, i) => part.cooked + (parts[i] ?? "")).join("");
    }
    if (node.type === "BinaryExpression" && node.operator === "+") {
      const left = value(node.left, env, seen), right = value(node.right, env, seen);
      return left === undefined || right === undefined ? undefined : left + right;
    }
    if (!["CallExpression", "NewExpression"].includes(node.type)) return undefined;
    const callee = name(node.callee);
    const args = (node.arguments ?? []).map((arg) => value(arg.expression, env, seen));
    if (callee === "repoRoot" || (callee === "cwd" && node.callee.object?.value === "process")) return checkout;
    if (callee === "fileURLToPath") return args[0];
    if (callee === "dirname" && args[0] !== undefined) return dirname(args[0]);
    if (["join", "resolve"].includes(callee) && args.length > 0 && args.every((arg) => typeof arg === "string")) return join(...args);
    if (["join", "resolve"].includes(callee) && args.at(-1) === undefined && args.slice(0, -1).every((arg) => typeof arg === "string") &&
        join(...args.slice(0, -1)) === dirname(target)) return target;
    if (/^readdir(?:Sync)?$/.test(callee) && args[0] === join(checkout, ".github/workflows")) return ["ci.yml"];
    if (callee === "URL" && args[0] !== undefined) {
      if (/^[a-z]+:/i.test(args[0])) return args[0];
      return args[1] === undefined ? undefined : join(dirname(args[1]), args[0]);
    }
    return undefined;
  };
  const bind = (pattern, item, env) => {
    if (!pattern) return;
    if (pattern.type === "Identifier") env.set(key(pattern), item);
    if (pattern.type === "ObjectPattern") for (const prop of pattern.properties) {
      bind(prop.value ?? prop.key, item?.[prop.key.value], env);
    }
    if (pattern.type === "ArrayPattern") pattern.elements.forEach((part, i) => { if (part) bind(part, item?.[i], env); });
  };
  const scans = new Set();
  const scan = (body, env) => {
    let found = false;
    walk(body, (node) => {
      if (found) return false;
      if (node.type === "ForOfStatement") {
        for (const item of value(node.right, env) ?? []) {
          const local = new Map(env);
          bind(node.left.declarations?.[0]?.id ?? node.left, item, local);
          if (scan(node.body, local)) found = true;
        }
      }
      if (node.type !== "CallExpression") return;
      if (/^(?:readFile(?:Sync)?|copyFile(?:Sync)?)$/.test(name(node.callee))) {
        const path = value(node.arguments[0]?.expression, env);
        if (typeof path === "string" && !/^[a-z]+:/i.test(path) && (path.startsWith("/") ? path : join(checkout, path)) === target) found = true;
      }
      if (["map", "forEach", "flatMap"].includes(name(node.callee))) {
        const callback = node.arguments[0]?.expression;
        const items = value(node.callee.object, env);
        if (Array.isArray(items) && callback?.type === "ArrowFunctionExpression") for (const item of items) {
          const local = new Map(env);
          bind(callback.params[0], item, local);
          if (scan(callback.body, local)) found = true;
        }
      }
      const helper = node.callee.type === "Identifier" && helpers.get(key(node.callee));
      if (!helper || scans.has(helper)) return;
      const supplied = node.arguments.map((arg) => value(arg.expression, env));
      if (!supplied.some((arg) => arg !== undefined)) return;
      const local = new Map(env);
      helper.params.forEach((param, i) => {
        const pattern = param.pat ?? param;
        bind(pattern, supplied[i], local);
      });
      scans.add(helper);
      if (scan(helper.body, local)) found = true;
      scans.delete(helper);
    });
    return found;
  };
  return scan(tree, new Map());
}

/**
 * THE VERDICT A RUN'S OUTPUT CARRIES — split from the spawn so the rule is testable without one.
 *
 * A run with no `# fail` summary is NOT a result: a killed or timed-out run prints the assertions
 * it reached and no totals, and reading that as "no failures" is how a truncated run gets mistaken
 * for a green one. Absent totals answer `undefined`, never `false`.
 */
export function suiteVerdictFrom(out) {
  const summary = /^# fail (\d+)$/m.exec(out);
  if (!summary) return undefined;
  return Number(summary[1]) > 0;
}

const SUITE_ARGV = ["--test", "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts"];

// diff-cov: process-boundary — running a suite in a child node cannot carry a DA hit without
// forking; everything this decides lives in suiteVerdictFrom above, unit-tested against the
// truncated, green and failing shapes, and every caller takes it as an injectable `runSuite`.
function suiteFails(suite, root = REPO_ROOT) {
  const res = spawnSync(process.execPath, [...SUITE_ARGV, suite], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  return { failed: suiteVerdictFrom(out), out };
}

/**
 * Run `suites` from `root`, `width` children at a time (one per suite, as `node --test` runs files),
 * each judged by {@link suiteVerdictFrom}; a child that cannot start answers `undefined`, never green.
 * A pool, not lock-step batches: one 60 s suite must not hold three idle slots (MEASURED below).
 *
 * Once a suite FAILS, no later suite can be the first catcher in order, so none is started and any
 * still running is stopped: each reads `null`, not run. Every suite before the first failure, and
 * that failure, always carries a verdict — exactly what classifyGuard's in-order loop asks for.
 */
export function suiteVerdicts(suites, root = process.cwd(), width = suites.length) {
  const verdicts = suites.map(() => null);
  const running = new Map();
  let firstFailure = Infinity;
  let next = 0;
  return new Promise((resolve) => {
    const launch = () => {
      while (running.size < Math.max(1, width) && next < Math.min(suites.length, firstFailure)) start(next++);
      if (running.size === 0) resolve(verdicts);
    };
    const start = (index) => {
      let out = "";
      const child = spawn(process.execPath, [...SUITE_ARGV, suites[index]], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      running.set(index, child);
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { out += chunk; });
      const settle = (failed) => {
        if (!running.delete(index)) return;
        if (index < firstFailure) verdicts[index] = { failed };
        if (failed === true && index < firstFailure) {
          firstFailure = index;
          for (const [later, stopped] of running) if (later > index) stopped.kill();
        }
        launch();
      };
      child.on("error", () => settle(undefined));
      child.on("close", () => settle(suiteVerdictFrom(out)));
    };
    launch();
  });
}

/** The default suite-pool width: the host core count less one, never below one — a core stays
 *  free, as the coverage shards (COVERAGE_SHARD_WORKERS) already leave one. */
export function ratchetPoolWidth(cores = availableParallelism()) {
  return Math.max(1, cores - 1);
}

/** {@link suiteVerdicts} for a synchronous caller: one child node runs the pool and prints the
 *  verdicts. Output that is not that verdict list is a run that proves nothing — `undefined` each. */
export function suitesFailTogether(suites, root = REPO_ROOT, width = ratchetPoolWidth()) {
  const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--suite-verdicts", String(width), ...suites], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  });
  try {
    const verdicts = JSON.parse(res.stdout);
    if (Array.isArray(verdicts) && verdicts.length === suites.length) return verdicts;
  } catch {
    // Not the verdict list: the batch is unmeasured, which the length check below also answers.
  }
  return suites.map(() => ({ failed: undefined }));
}

/**
 * W1-T3220's wall clock: a full pass ran every suite ONE AT A TIME, ~5 min for the corpus control
 * and up to ~4.5 min per guard whose catcher sorts late — 34 min and still unfinished when
 * ci-shard 1's 35-min ceiling cancelled #12981 (2026-10-19, 46 guards over 118 suites). MEASURED
 * locally on that corpus, 4 cores beside a running preflight: one at a time 331 s, lock-step
 * batches of 3 257 s, a pool of 3 161 s.
 *
 * This keeps classifyGuard and redCorpus exactly as they are — they still ask for one suite at a
 * time, in order, and stop at the first catcher — but answers each ask from one pooled run of the
 * suites still unmeasured under the SAME tree. A verdict is valid only for the tree it ran against:
 * `reset` before every mutant (and after it), so no verdict crosses from one mutant to the next.
 */
export function prefetchingRunner(runBatch, width) {
  const verdicts = new Map();
  return {
    reset: () => verdicts.clear(),
    run(suite, suites, root) {
      if (!verdicts.has(suite)) {
        const batch = [suite, ...suites.slice(suites.indexOf(suite) + 1).filter((s) => !verdicts.has(s) && s !== suite)];
        runBatch(batch, root, Math.max(1, width)).forEach((verdict, i) => {
          if (verdict) verdicts.set(batch[i], verdict);
        });
      }
      return verdicts.get(suite) ?? { failed: undefined };
    },
  };
}

/** An unreadable or unparseable baseline is an EMPTY one, never a crash: a ratchet that dies on
 *  its own record file cannot report the thing it exists to report. */
export function readBaseline(path = BASELINE, read = readFileSync) {
  try {
    return JSON.parse(read(path, "utf8"));
  } catch {
    return { guards: {} };
  }
}

/** Only scratch workflows are mutated; an interrupted run cannot alter the checkout. */
export function withMutant(guard, original, fn, io) {
  if (io === undefined) {
    return withScratchCopy(REPO_ROOT, ciReadingSuites(), (root) =>
      withMutant(guard, original, () => fn(root), { path: join(root, ".github/workflows/ci.yml"), write: writeFileSync }));
  }
  io.write(io.path, mutateGuardLine(original, guard));
  const restore = () => io.write(io.path, original);
  try {
    return fn();
  } finally {
    restore();
  }
}

/**
 * COVERED means some suite can tell the mutant from the real thing. `runSuite` is injected so the
 * decision is testable without a four-minute real run -- the seam is the whole reason this is a
 * separate export rather than an inline loop.
 */
/**
 * THE POSITIVE CONTROL, AND IT IS NOT OPTIONAL. {@link classifyGuard} calls a guard COVERED the
 * moment any suite fails under the mutant, and it cannot tell "failed BECAUSE of the mutant" from
 * "was already failing". So a single red suite anywhere in the corpus makes EVERY guard read
 * covered and this whole ratchet reports a clean tree it never measured.
 *
 * MEASURED while building this, which is why it exists: a stale entry left this ratchet's own
 * suite red, that suite sorted first in the corpus, and a full re-seed reported "0 uncovered"
 * against a tree with eleven. A vacuous pass, produced by the gate written to refuse them.
 *
 * When `confirm` is supplied, rerun each non-green suite alone before reporting it. A run with
 * no `# fail` summary still blocks if the confirming run also cannot prove the suite green.
 */
export function redCorpus(suites, runSuite = suiteFails, confirm = undefined) {
  return suites.flatMap((suite) => {
    let { failed } = runSuite(suite);
    if (failed !== false && confirm !== undefined) failed = confirm(suite).failed;
    if (failed === false) return [];
    return [{ suite, why: failed === undefined ? "produced no `# fail` summary" : "is already failing" }];
  });
}

/**
 * Put the suites that name a guard's job first, keeping each group in corpus order.
 *
 * classifyGuard stops at the first suite that fails under the mutant, so the order sets the cost
 * but never the verdict: the same suites run until one fails, and none is dropped. MEASURED on
 * #16527's cancelled ci-shard (1/8) (2026-11-03): the catcher of a coverage-ratchet-required guard
 * sat at corpus index 137 of 137, and under this order it is 14th; the step ran past the job's
 * 35-min ceiling while measuring ~30 guards.
 */
export function catcherFirst(job, suites, textOf) {
  const names = new RegExp(`(^|[^\\w-])${job.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`);
  const named = suites.filter((suite) => names.test(textOf(suite)));
  return [...named, ...suites.filter((suite) => !named.includes(suite))];
}

/**
 * INVARIANT a-load-induced-catch-is-not-a-catch: a suite that fails under the mutant only while the
 * pool is loaded never makes a guard COVERED. `confirm(suite, root)` is a serial, uncached re-run of
 * the catching suite in the mutant's own tree; a pooled failure counts only when it fails again
 * alone, and one that does not reproduce moves on to the next suite. Omitted, a failure counts as it
 * always did.
 */
export function classifyGuard(guard, original, suites, runSuite = suiteFails, apply = withMutant, confirm = undefined) {
  return apply(guard, original, (root) => {
    for (const suite of suites) {
      const { failed } = runSuite(suite, root);
      // STOP AT THE FIRST SUITE THAT NOTICES. One is the whole question: a guard is COVERED when
      // some test can tell the mutant from the real thing. Running the rest buys nothing and is
      // what would make this too slow to keep.
      if (failed === true && (confirm === undefined || confirm(suite, root).failed === true)) return { covered: true, by: suite };
    }
    return { covered: false, by: undefined };
  });
}

/**
 * W1-T3703 — split UNCOVERED, non-baselined guards into ones THIS DIFF CAUSED and ones it
 * INHERITED from the merge base, built on comment-load-ratchet's own caused-vs-inherited rule
 * (design note i) instead of restating it. A guard's boolean verdict is modelled as the same
 * "count" shape that rule already compares: uncovered is `comments: 1`, covered is `0`, so "this
 * diff's count is no worse than the merge base already carried" decides both gates identically.
 *
 * A guard absent from `baseGuardsByKey` is unconditionally CAUSED — design note iii, the guard's
 * direction never changes, a genuinely new guarded mutation is still refused. `classifyAtBase` is
 * injected so this is testable with no real mutation run; the real caller re-runs `classifyGuard`
 * against the merge base's own ci.yml text, and only for a guard whose key matches something
 * already there, mirroring the sibling's "only breaching entries pay for the base read".
 */
export function splitCoverageViolations(uncovered, baseGuardsByKey, classifyAtBase) {
  const violations = uncovered.map((guard) => ({ path: guard.key, comments: 1, baseline: 0, guard }));
  const baseComments = {};
  for (const v of violations) {
    const baseGuard = baseGuardsByKey.get(v.path);
    if (baseGuard !== undefined) baseComments[v.path] = classifyAtBase(baseGuard).covered ? 0 : 1;
  }
  const split = splitCommentLoadViolations(violations, baseComments);
  return { caused: split.caused.map((v) => v.guard), inherited: split.inherited.map((v) => v.guard) };
}

/** Design note iv: a recorded exemption whose guard key no longer names a live guard in ci.yml is
 *  dropped whenever the ledger is REWRITTEN — a renamed job or a removed guard must not leave a
 *  permanent, unreachable exemption sitting in the file forever. */
export function pruneStaleBaselineGuards(guards, liveKeys) {
  const out = {};
  for (const [key, entry] of Object.entries(guards)) {
    if (liveKeys.has(key)) out[key] = entry;
  }
  return out;
}

/** The reason recorded for a guard the merge-base split found ALREADY uncovered there — worded
 *  like comment-load-ratchet's own inherited-growth line (design note ii) so a reader who already
 *  knows that phrase reads this one the same way. */
export function inheritedGuardReason(mergeBase) {
  return (
    `RECORDED by the merge-base split: this guard was already UNCOVERED at ${mergeBase.slice(0, 12)} -- ` +
    "inherited, not this diff's growth; the ledger is updated. Replace this reason once someone covers it."
  );
}

/**
 * `io` EXISTS SO THIS FUNCTION IS TESTABLE, and that is not a courtesy: every refusal below is a
 * verdict about the tree, and a verdict nothing can drive is a verdict nobody has shown works —
 * the same argument git-push.ts's own leaf makes for its `exec` seam. Omitted, every field is the
 * real one and the behaviour is byte-identical.
 */
export function main(argv, io = {}) {
  let scratch;
  const cleanup = () => scratch?.cleanup();
  const getScratch = (suites) => {
    if (scratch === undefined) {
      scratch = io.createScratch?.(suites) ?? createScratchCopy(io.root ?? REPO_ROOT, suites, io.scratchParent ?? tmpdir());
      process.once("exit", cleanup);
    }
    return scratch.root;
  };
  try {
    return measure(argv, io, getScratch);
  } finally {
    process.removeListener("exit", cleanup);
    cleanup();
  }
}

function measure(argv, io, getScratch) {
  const root = io.root ?? REPO_ROOT;
  const readCi = io.readCi ?? (() => readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
  const baselineOf = io.readBaseline ?? (() => readBaseline(join(root, "scripts/workflow-guard-mutation-baseline.json")));
  const suitesOf = io.suites ?? (() => ciReadingSuites(root));
  // An injected runSuite is asked one suite at a time, as before; the real one runs a batch at once.
  const batches = io.runSuite === undefined
    ? prefetchingRunner(io.runBatch ?? suitesFailTogether, io.width ?? ratchetPoolWidth())
    : undefined;
  const runSuite = (suite, suites) => (batches ? batches.run(suite, suites, getScratch(suites)) : io.runSuite(suite, getScratch(suites)));
  const freshTree = (measureTree) => {
    batches?.reset();
    try {
      return measureTree();
    } finally {
      batches?.reset();
    }
  };
  const suiteTexts = new Map();
  const suiteText = (suite) => {
    if (!suiteTexts.has(suite)) {
      let text = "";
      try {
        text = readFileSync(join(root, suite), "utf8");
      } catch {
        // An unreadable suite names no job: it keeps its corpus place in the second group and still runs.
      }
      suiteTexts.set(suite, text);
    }
    return suiteTexts.get(suite);
  };
  // Confirmation runs serially in the scratch tree being measured. An injected runSuite owns
  // the verdict unless the caller also supplies confirmSuite.
  const confirmSuite = io.confirmSuite ?? (io.runSuite === undefined ? suiteFails : undefined);
  const classify = io.classify ?? ((guard, original, suites) => freshTree(() => {
    // The pool prefetches the suites after the one asked for, so it must see this same order.
    const ordered = catcherFirst(guard.job, suites, suiteText);
    return classifyGuard(guard, original, ordered, (suite) => runSuite(suite, ordered),
      (g, text, fn) => withMutant(g, text, fn, { path: join(getScratch(suites), ".github/workflows/ci.yml"), write: writeFileSync }),
      confirmSuite && ((suite) => confirmSuite(suite, getScratch(suites))));
  }));
  const corpusCheck = io.redCorpus ?? ((suites) => freshTree(() => redCorpus(
    suites,
    (suite) => runSuite(suite, suites),
    confirmSuite && ((suite) => confirmSuite(suite, getScratch(suites))),
  )));
  const writeBaseline = io.writeBaseline ?? ((text) => writeFileSync(join(root, "scripts/workflow-guard-mutation-baseline.json"), text));
  // W1-T3703: the merge-base a "caused vs inherited" split is judged against, resolved fresh each
  // run (never a stored number) — same shape as comment-load-ratchet's own readBaseDiff.
  const resolveMergeBase = io.resolveMergeBase ?? ((ref) => {
    const out = execFileSync("git", ["-C", root, "merge-base", ref, "HEAD"], { encoding: "utf8" }).trim();
    if (!/^[0-9a-f]{40}$/i.test(out)) throw new Error(`git did not return a commit identity for ${ref}`);
    return out;
  });
  const readCiAtBase = io.readCiAtBase ?? ((base) => {
    const res = spawnSync("git", ["-C", root, "show", `${base}:.github/workflows/ci.yml`], { encoding: "utf8" });
    return res.status === 0 ? res.stdout : undefined;
  });
  const log = io.log ?? console.log;
  const err = io.err ?? console.error;
  const list = argv.includes("--list");
  const all = argv.includes("--all");
  const seed = argv.includes("--seed");
  const baseFlagIndex = argv.indexOf("--base");
  const mergeBaseRef = baseFlagIndex !== -1 && argv[baseFlagIndex + 1] !== undefined ? argv[baseFlagIndex + 1] : "origin/main";
  const original = readCi();
  const guards = enumerateSkipGuards(original);
  if (guards.length === 0) {
    err("workflow-guard-mutation: NO skip-shaped guards found in ci.yml - the enumerator sees nothing, which is a defect in this script, not a clean tree. FAILING.");
    return 1;
  }
  const currentKeys = new Set(guards.map((g) => g.key));
  if (list) {
    for (const g of guards) log(`${String(g.line).padStart(5)}  ${g.key}`);
    log(`\nworkflow-guard-mutation: ${guards.length} skip-shaped guard(s).`);
    return 0;
  }
  const baseline = baselineOf();
  const suites = suitesOf();
  if (suites.length === 0) {
    err("workflow-guard-mutation: no ci.yml-reading suites found - every guard would read UNCOVERED for want of a corpus, not for want of coverage. FAILING.");
    return 1;
  }
  // THE CONTROL RUNS FIRST, BEFORE A SINGLE MUTANT IS WRITTEN - see redCorpus.
  const red = corpusCheck(suites);
  if (red.length > 0) {
    err(
      "workflow-guard-mutation: REFUSING to measure - the corpus is not green on the UNMUTATED tree:\n" +
        red.map((r) => `  - ${r.suite} ${r.why}`).join("\n") +
        "\nA guard is called covered when a suite fails under its mutant, and that cannot be told apart\n" +
        "from a suite that was already failing. Every guard would read COVERED and this ratchet would\n" +
        "report a clean tree it never measured. Fix the corpus, then re-run.",
    );
    return 1;
  }
  const uncovered = [];
  const measured = [];
  for (const g of guards) {
    const recorded = baseline.guards?.[g.key];
    if (recorded && !all && !seed) {
      log(`BASELINED  ${g.key}\n           reason: ${recorded.reason}`);
      continue;
    }
    const { covered, by } = classify(g, original, suites);
    measured.push({ guard: g, covered, by });
    if (covered) log(`COVERED    ${g.key}\n           distinguished by ${by}`);
    else {
      log(`UNCOVERED  ${g.key}`);
      uncovered.push(g);
    }
  }
  if (seed) {
    // Design note iv: prune a stale exemption here too — --seed is also "the ledger is rewritten".
    const guardsOut = pruneStaleBaselineGuards(baseline.guards ?? {}, currentKeys);
    for (const g of uncovered) {
      guardsOut[g.key] = guardsOut[g.key] ?? {
        reason: "RECORDED UNMEASURED by --seed: no test distinguishes this skip firing unconditionally. Replace this line with why that is acceptable, or cover it.",
      };
    }
    writeBaseline(`${JSON.stringify({ guards: guardsOut }, null, 2)}\n`);
    log(`\nworkflow-guard-mutation: recorded ${uncovered.length} uncovered guard(s) in ${BASELINE}.`);
    return 0;
  }

  // W1-T3703: a diff is refused only for what IT added — design note i. Only the violating guards
  // pay for a read of the merge base, so a clean run (the common case) costs nothing extra.
  let caused = uncovered;
  let inherited = [];
  if (!all && uncovered.length > 0) {
    let mergeBase;
    let baseText;
    try {
      mergeBase = resolveMergeBase(mergeBaseRef);
      baseText = readCiAtBase(mergeBase);
    } catch (e) {
      err(
        `workflow-guard-mutation: could not resolve the merge base against ${mergeBaseRef} to split caused-vs-inherited violations: ${String(e.message ?? e)}`,
      );
      return 1;
    }
    // ci.yml did not exist at the base at all (a brand-new workflow): nothing to inherit, so every
    // guard is CAUSED — the empty map falls through splitCoverageViolations' own "absent" arm.
    const baseGuardsByKey = baseText === undefined
      ? new Map()
      : new Map(enumerateSkipGuards(baseText).map((bg) => [bg.key, bg]));
    const split = splitCoverageViolations(uncovered, baseGuardsByKey, (bg) => classify(bg, baseText, suites));
    caused = split.caused;
    inherited = split.inherited;
    if (inherited.length > 0) {
      const guardsOut = pruneStaleBaselineGuards(baseline.guards ?? {}, currentKeys);
      for (const g of inherited) guardsOut[g.key] = { reason: inheritedGuardReason(mergeBase) };
      writeBaseline(`${JSON.stringify({ guards: guardsOut }, null, 2)}\n`);
      for (const g of inherited) {
        log(
          `${g.key} is UNCOVERED, but was already UNCOVERED at the merge base -- inherited, not this diff's growth; the ledger is updated.`,
        );
      }
    }
  }

  log(
    `\nworkflow-guard-mutation: ${measured.filter((m) => m.covered).length} covered, ${caused.length} uncovered, ` +
      `${inherited.length} inherited, ${guards.length - measured.length} baselined, across ${guards.length} guard(s) and ${suites.length} ci.yml-reading suite(s).`,
  );
  if (caused.length > 0 && !all) {
    err(
      `workflow-guard-mutation: BLOCKED -- ${caused.length} skip guard(s) can fire UNCONDITIONALLY with every test still green:\n` +
        caused.map((g) => `  - ci.yml:${g.line}  ${g.key}`).join("\n") +
        "\nA guard no test can distinguish turns a required check into a green no-op. Add a case that\n" +
        `asserts the skip does NOT fire on the other side, or record it in ${BASELINE} with the reason.`,
    );
    return 1;
  }
  return 0;
}

// diff-cov: process-boundary — CLI dispatch: process.exit(main(...)) cannot carry a DA hit without
// forking the process; main's own verdicts — the no-guards and empty-corpus refusals, the red-corpus
// refusal, the uncovered block, the baselined skip, --list, --all and --seed — are unit-tested
// through its `io` seam in test/a-ci-skip-guard-can-fire-unconditionally.test.ts.
if (process.argv[1] && process.argv[1].endsWith("workflow-guard-mutation-ratchet.mjs")) {
  if (process.argv[2] === "--suite-verdicts") {
    suiteVerdicts(process.argv.slice(4), process.cwd(), Number(process.argv[3])).then((verdicts) => process.stdout.write(JSON.stringify(verdicts)));
  } else process.exit(main(process.argv.slice(2)));
}
