/**
 * W1-T16356: the spawn rule. A `lint-plan` child reads the host's config under HOME, and the tools it starts read
 * XDG_CONFIG_HOME, so a test that spawns one is named unless it passes an env that points BOTH at a fixture
 * directory. Inheriting `process.env` does not count: the preload's temporary HOME is gone in a run without the
 * preload, and nothing in the preload sets XDG_CONFIG_HOME.
 *
 * The rule observes only: it reads test/ as text and names what it finds. It judges what it can read in the one
 * file: an env built by a function call or imported from another module is named, because nothing shows that it
 * redirects either variable.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { findFixtureConfigPathViolations } from "#src/lib/config.js";
import { maskLiterals, stripComments } from "#src/lib/test-impact-map.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REDIRECTED = ["HOME", "XDG_CONFIG_HOME"] as const;

/** A child-process call, or the preflight's own wrapper of one. A dotted `.exec(` is a RegExp's, not a child's. */
const SPAWN_CALL = /(?:\b(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|execSync|fork|defaultPreflightSpawn)|(?<!\.)\bexec)\s*\(/g;

/** The ways a command or argv names lint-plan: the verb, its npm script, its two wrapper scripts, a shell line. */
const RUNS_LINT_PLAN = /["'`]lint-plan(?::fast)?["'`]|lint-plan-(?:offline|precheck)\.mjs["'`]|(?:rmd|run-task\.ts|npm run(?: --silent)?) lint-plan\b/;

const INHERITED = /process\.env(?:\.|\[\s*["'])(?:HOME|XDG_CONFIG_HOME)\b|\bhomedir\s*\(|^(?:undefined|""|''|``)$/;

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** One file's source with comments removed, and the same text with every literal's body blanked. */
interface Source {
  code: string;
  mask: string;
}

interface Span {
  start: number;
  end: number;
}

const textOf = (src: Source, span: Span): string => src.code.slice(span.start, span.end).trim();

/** The comma-separated parts from `from` up to the bracket that closes them (or a top-level `;`). */
function parts(src: Source, from: number): Span[] {
  const out: Span[] = [];
  let depth = 0;
  let start = from;
  let i = from;
  for (; i < src.mask.length; i++) {
    const c = src.mask[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && c === ";") break;
    else if (depth === 0 && c === ",") {
      out.push({ start, end: i });
      start = i + 1;
    }
  }
  out.push({ start, end: i });
  return out.filter((span) => textOf(src, span) !== "");
}

/** The initializer of the last `const|let|var name =` before `before`. */
function binding(src: Source, name: string, before: number): Span | undefined {
  const declaration = new RegExp(`\\b(?:const|let|var)\\s+${name.replaceAll("$", "\\$")}\\s*(?::[^=;]+)?=(?![=>])\\s*`, "g");
  const last = [...src.mask.slice(0, before).matchAll(declaration)].at(-1);
  return last ? parts(src, last.index + last[0].length)[0] : undefined;
}

/** The keys an object expression can be read to set, later ones winning: a literal, or a name bound to one. */
function entries(src: Source, span: Span, before: number): Map<string, Span> {
  const out = new Map<string, Span>();
  const text = textOf(src, span);
  const merge = (from: Map<string, Span>): void => from.forEach((value, key) => out.set(key, value));
  if (IDENTIFIER.test(text)) {
    const bound = binding(src, text, before);
    if (!bound) return out;
    merge(entries(src, bound, bound.start));
    const assigned = new RegExp(`(?<![\\w$.])${text.replaceAll("$", "\\$")}(?:\\.(\\w+)|\\[\\s*["'](\\w+)["']\\s*\\])\\s*=(?!=)\\s*`, "g");
    for (const m of src.code.slice(0, before).matchAll(assigned)) {
      if (m.index < bound.start) continue;
      const value = parts(src, m.index + m[0].length)[0];
      if (value) out.set(m[1] ?? m[2]!, value);
    }
  } else if (text.startsWith("{")) {
    for (const part of parts(src, src.mask.indexOf("{", span.start) + 1)) {
      const entry = textOf(src, part);
      const at = part.start + src.code.slice(part.start, part.end).indexOf(entry);
      const pair = /^["']?(\w+)["']?\s*:\s*/.exec(entry);
      if (entry.startsWith("...")) merge(entries(src, { start: at + 3, end: part.end }, before));
      else if (pair) out.set(pair[1]!, { start: at + pair[0].length, end: part.end });
      else if (IDENTIFIER.test(entry)) out.set(entry, part);
    }
  }
  return out;
}

/** True when the value is readable as something other than the host's own directory. */
function pointsAtAFixture(src: Source, value: Span | undefined, before: number): boolean {
  if (!value) return false;
  const text = textOf(src, value);
  const bound = IDENTIFIER.test(text) ? binding(src, text, before) : undefined;
  return !INHERITED.test(bound ? textOf(src, bound) : text);
}

/** True when the command or argv names lint-plan, itself or through a name bound in this file. */
function runsLintPlan(src: Source, args: readonly Span[], before: number): boolean {
  return args.slice(0, 2).some((span) => {
    const names = src.mask.slice(span.start, span.end).match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? [];
    const bound = names.map((name) => binding(src, name, before)).filter((b): b is Span => b !== undefined);
    return [span, ...bound].some((s) => RUNS_LINT_PLAN.test(textOf(src, s)));
  });
}

/** Names each spawn of a lint-plan child that leaves HOME or XDG_CONFIG_HOME unredirected. `spawns` counts every
 *  lint-plan spawn the rule saw, so an empty `named` can be told from a blind scan. */
export function lintPlanSpawnRule(files: ReadonlyArray<{ path: string; content: string }>): { named: string[]; spawns: number } {
  const named: string[] = [];
  let spawns = 0;
  for (const { path, content } of files) {
    if (!content.includes("lint-plan")) continue;
    const code = stripComments(content, { keepLines: true });
    const src: Source = { code, mask: maskLiterals(code) };
    for (const call of src.mask.matchAll(SPAWN_CALL)) {
      const args = parts(src, call.index + call[0].length);
      if (!runsLintPlan(src, args, call.index)) continue;
      spawns++;
      const env = args.slice(1).map((arg) => entries(src, arg, call.index).get("env")).find((value) => value !== undefined);
      const set = env ? entries(src, env, call.index) : new Map<string, Span>();
      const left = REDIRECTED.filter((key) => !pointsAtAFixture(src, set.get(key), call.index));
      if (left.length === 0) continue;
      const line = code.slice(0, call.index).split("\n").length;
      named.push(`${path}:${line}: spawns a lint-plan child without redirecting ${left.join(" and ")} to a fixture directory`);
    }
  }
  return { named, spawns };
}

const PATH = "test/fixture.test.ts";
const judge = (...lines: string[]) => lintPlanSpawnRule([{ path: PATH, content: lines.join("\n") }]);
const lintSpawn = (options: string): string => `spawnSync(process.execPath, ["--import", "tsx", "src/run-task.ts", "lint-plan"], ${options});`;

test("a test that spawns lint-plan without a redirected HOME or XDG_CONFIG_HOME is named by the spawn rule", () => {
  const refused: [string, string][] = [
    [`{ cwd: dir }`, "HOME and XDG_CONFIG_HOME"],
    [`{ env: { ...process.env } }`, "HOME and XDG_CONFIG_HOME"],
    [`{ env: { ...process.env, HOME: home } }`, "XDG_CONFIG_HOME"],
    [`{ env: { ...process.env, XDG_CONFIG_HOME: xdg } }`, "HOME"],
    [`{ env: { HOME: process.env.HOME, XDG_CONFIG_HOME: homedir() } }`, "HOME and XDG_CONFIG_HOME"],
    [`{ env: { HOME: undefined, XDG_CONFIG_HOME: "" } }`, "HOME and XDG_CONFIG_HOME"],
    [`{ env: hostEnv() }`, "HOME and XDG_CONFIG_HOME"],
  ];
  for (const [options, left] of refused) {
    assert.deepEqual(judge(lintSpawn(options)).named, [`${PATH}:1: spawns a lint-plan child without redirecting ${left} to a fixture directory`], options);
  }

  // Each other way a test starts lint-plan is the same spawn.
  for (const call of [
    `execFileSync(join(root, "bin", "rmd"), ["lint-plan"], { cwd: other });`,
    `spawnSync("npm", ["run", "--silent", "lint-plan:fast"]);`,
    `spawnSync(process.execPath, [join(dir, "scripts", "lint-plan-precheck.mjs")]);`,
    `spawn(process.execPath, [join(root, "scripts/lint-plan-offline.mjs")]);`,
    `execSync("rmd lint-plan --offline");`,
    `defaultPreflightSpawn(process.execPath, [join(root, "scripts/lint-plan-offline.mjs")], opts);`,
    `const argv = ["run-task.ts", "lint-plan"];\nchild_process.spawn(process.execPath, argv, { cwd: root });`,
  ]) {
    assert.equal(judge(call).named.length, 1, call);
  }

  // Both redirected, however the env is put together, is cleared, and the spawn was still seen.
  for (const cleared of [
    [lintSpawn(`{ env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config") } }`)],
    [`const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };`, `env.XDG_CONFIG_HOME = home;`, lintSpawn(`{ env }`)],
    [`const base = { HOME: home };`, `const options = { env: { ...base, XDG_CONFIG_HOME: home } };`, lintSpawn("options")],
  ]) {
    assert.deepEqual(judge(...cleared), { named: [], spawns: 1 }, cleared.join("\n"));
  }
});

test("a fixture that seeds a wrong-shaped config.json and spawns no lint-plan child is still cleared by the spawn rule", () => {
  // Assembled, so this file's own source never holds the wrong-shaped seed the config-path census reports.
  const legacy = [".remudero", "config.json"].map((segment) => JSON.stringify(segment)).join(", ");
  const seeds = [
    `import { loadConfig } from "#src/lib/config.js";`,
    `writeFileSync(join(dir, ${legacy}), "{}");`,
    `spawnSync("git", ["log", "--grep", "tidy the lint-plan notes"], { cwd: dir });`,
    `// spawnSync("rmd", ["lint-plan"]);`,
    `const hit = /lint-plan/.exec("lint-plan");`,
    "const DATA = `spawnSync(\"rmd\", [\"lint-plan\"]);`;",
    "loadConfig();",
  ];
  assert.deepEqual(judge(...seeds), { named: [], spawns: 0 });
  // The config-path census keeps its own verdict on the same text, cleared here and reported once HOME is redirected.
  assert.deepEqual(findFixtureConfigPathViolations([{ path: PATH, content: seeds.join("\n") }]), []);
  assert.equal(findFixtureConfigPathViolations([{ path: PATH, content: [...seeds, "process.env.HOME = dir;"].join("\n") }]).length, 1);
  // Control: the same fixture is named as soon as it does spawn one.
  assert.equal(judge(...seeds, lintSpawn(`{ cwd: dir }`)).named.length, 1);
});

test("the spawn rule reads the tracked test tree and reports the lint-plan spawns it names", (t) => {
  const files = execFileSync("git", ["-C", REPO_ROOT, "ls-files", "test"], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\n")
    .filter((path) => path.endsWith(".ts"))
    .map((path) => ({ path, content: readFileSync(join(REPO_ROOT, path), "utf8") }));
  const { named, spawns } = lintPlanSpawnRule(files);
  assert.ok(spawns > 0, `the rule saw no lint-plan spawn in ${files.length} files, so it saw nothing`);
  for (const line of named) t.diagnostic(line);
});
