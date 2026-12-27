// @census-reads: .github/workflows/ scripts/ src/ packages/
// @source-text-subject: workflow commands and their static import closures are this census's subject.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { builtinModules, stripTypeScriptTypes } from "node:module";
import { join, posix } from "node:path";
import { test } from "node:test";
import { parse as parseModule } from "acorn";
import { parse as parseYaml, stringify } from "yaml";
// @ts-ignore the executable .mjs module has no declaration file.
import * as precheck from "#scripts/census-precheck.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { repoSnapshot } from "#test/helpers/repo-snapshot.js";

type Step = { name?: string; if?: unknown; run?: string };
type Run = { workflow: string; job: string; step: string; script: string };
type Reader = (path: string) => string | null;
const SUITE = "test/rules/a-script-ci-runs-before-npm-ci-imports-only-builtins.test.ts";
const BUILTINS = new Set(builtinModules);
const INSTALL = ["npm", "ci"].join(" ");

function preInstallRuns(workflow: string, text: string): Run[] {
  const jobs = (parseYaml(text) as { jobs?: Record<string, { steps?: Step[] }> } | null)?.jobs ?? {};
  const runs: Run[] = [];
  for (const [job, body] of Object.entries(jobs)) {
    const steps = body.steps ?? [];
    // Match the command, not a comment or an echo describing a skipped install.
    const install = steps.findIndex((s) => /^\s*npm\s+ci\b/m.test(s.run ?? ""));
    const installText = steps[install]?.run ?? "";
    const canSkip = install >= 0 && (steps[install].if !== undefined
      || /\bexit\s+0\b/.test(installText.slice(0, installText.search(/^\s*npm\s+ci\b/m))));
    steps.forEach((step, i) => {
      if (install >= 0 && i >= install && !canSkip) return;
      for (const match of (step.run ?? "").matchAll(/(?<![\w.-])node\s+((?:--[\w-]+\s+)*)scripts\/([\w./-]+\.mjs)\b/g)) {
        if (/--(?:import|loader|experimental-loader)\b/.test(match[1])) continue;
        runs.push({ workflow, job, step: step.name ?? `step ${i + 1}`, script: `scripts/${match[2]}` });
      }
    });
  }
  return runs;
}

function packageChains(entry: string, read: Reader): string[][] {
  const found: string[][] = [];
  const seen = new Set<string>();
  function walk(path: string, chain: string[]): void {
    if (seen.has(path)) return;
    seen.add(path);
    const text = read(path);
    if (text === null) { found.push([...chain, `<missing ${path}>`]); return; }
    if (path.endsWith(".json")) return;
    const source = path.endsWith(".ts") ? stripTypeScriptTypes(text) : text;
    const ast = parseModule(source, { ecmaVersion: "latest", sourceType: "module" });
    for (const node of ast.body) {
      if ((node.type !== "ImportDeclaration" && node.type !== "ExportNamedDeclaration"
        && node.type !== "ExportAllDeclaration") || !node.source) continue;
      const spec = String(node.source.value);
      if (spec.startsWith("node:") || BUILTINS.has(spec)) continue;
      if (!spec.startsWith(".")) { found.push([...chain, spec]); continue; }
      const target = posix.normalize(posix.join(posix.dirname(path), spec));
      walk(target, [...chain, target]);
    }
  }
  walk(entry, [entry]);
  return found;
}

function violations(workflows: Record<string, string>, read: Reader): string[] {
  return Object.entries(workflows).flatMap(([workflow, text]) => preInstallRuns(workflow, text).flatMap((run) =>
    packageChains(run.script, read).map((chain) =>
      `${workflow} job ${run.job} step "${run.step}" script ${run.script}: ${chain.join(" -> ")}`)));
}

const sources = repoSnapshot(REPO_ROOT);
const readSource: Reader = (path) => existsSync(join(REPO_ROOT, path)) ? sources.read(path) : null;
const realWorkflows = (): Record<string, string> => Object.fromEntries(readdirSync(join(REPO_ROOT, ".github/workflows"))
  .filter((name) => name.endsWith(".yml")).sort().map((name) => [`.github/workflows/${name}`, readSource(`.github/workflows/${name}`)!]));
const workflow = (...steps: Step[]): string => stringify({ jobs: { gate: { steps } } });
const command = (script: string): Step => ({ name: script, run: `node scripts/${script}.mjs` });
const memory = (files: Record<string, string>): Reader => (path) => files[path] ?? null;
const importFrom = (spec: string): string => `import ${JSON.stringify(spec)};`;
const exportFrom = (spec: string): string => `export * from ${JSON.stringify(spec)};`;

test("W1-T11255 criterion 1: a pre-install CI script loads only built-ins and repo files", () => {
  const workflows = realWorkflows();
  const runs = Object.entries(workflows).flatMap(([name, text]) => preInstallRuns(name, text));
  assert.ok(runs.length > 0, "the census must read workflow commands");
  assert.ok(runs.some((r) => r.job === "mutation-ratchet" && r.script === "scripts/mutation-ratchet.mjs"),
    "the shell fast lane must include the script that regressed in #16275");
  assert.deepEqual(precheck.PRECHECK_PARITY[SUITE], { modeled: precheck.evaluateAdmittedCensusSuites });
  for (const changed of [SUITE, ".github/workflows/ci.yml", "scripts/lib/leaf.mjs", "src/lib/leaf.ts"]) {
    const asked: string[] = [];
    precheck.evaluateAdmittedCensusSuites({ changed: [changed], loadMembers: () => [],
      readHead: (path: string) => path === SUITE ? "" : path === changed ? importFrom("package-added-by-an-edit") : null,
      readBase: () => null,
      runSuites: (files: string[]) => { asked.push(...files); return []; } });
    assert.ok(asked.includes(SUITE), `precheck must ask this census for ${changed}`);
  }
  assert.deepEqual(violations(workflows, readSource), []);
});

test("pre-install selection covers absent, unconditional, conditional and shell-skipped installs", () => {
  const scripts = (text: string) => preInstallRuns("w.yml", text).map((r) => r.script);
  assert.deepEqual(scripts(workflow(command("a"), { run: INSTALL }, command("b"))), ["scripts/a.mjs"]);
  assert.deepEqual(scripts(workflow(command("a"), command("b"))), ["scripts/a.mjs", "scripts/b.mjs"]);
  assert.deepEqual(scripts(workflow({ run: INSTALL, if: "needs.scope.outputs.source == 'true'" }, command("b"))), ["scripts/b.mjs"]);
  assert.deepEqual(scripts(workflow({ run: `if [ "$CLASS" != SOURCE ]; then\n  exit 0\nfi\n${INSTALL}` }, command("b"))), ["scripts/b.mjs"]);
  assert.deepEqual(scripts(workflow({ run: `echo "skipping ${INSTALL}"` }, command("a"), { run: INSTALL }, command("b"))), ["scripts/a.mjs"]);
  assert.deepEqual(scripts(workflow({ run: [
    "node --import tsx scripts/loaded.mjs", "node --loader=tsx scripts/loaded.mjs",
    "node --experimental-loader tsx scripts/loaded.mjs", "node --expose-internals scripts/plain.mjs",
    'RESULT="$(node scripts/substitution.mjs)"', "node scripts/another.mjs && node scripts/last.mjs",
  ].join("\n") })), ["scripts/plain.mjs", "scripts/substitution.mjs", "scripts/another.mjs", "scripts/last.mjs"]);
  assert.deepEqual(preInstallRuns("w.yml", stringify({ jobs: { reusable: { uses: "./reusable.yml" } } })), []);
});

test("static relative imports, side effects, re-exports and cycles report a complete package chain", () => {
  const read = memory({
    "scripts/a.mjs": `${importFrom("./lib/b.mjs")}\nimport 'fs'; import 'node:test'; import 'path/posix';`,
    "scripts/lib/b.mjs": exportFrom("./c.mjs"),
    "scripts/lib/c.mjs": `export { x } from "left-pad";\n${importFrom("../a.mjs")}`,
  });
  assert.deepEqual(violations({ "w.yml": workflow(command("a")) }, read), [
    'w.yml job gate step "a" script scripts/a.mjs: scripts/a.mjs -> scripts/lib/b.mjs -> scripts/lib/c.mjs -> left-pad',
  ]);
  assert.deepEqual(packageChains("scripts/a.mjs", memory({ "scripts/a.mjs": "import 'fs/nonexistent';" })),
    [["scripts/a.mjs", "fs/nonexistent"]], "only actual built-ins pass");
  assert.deepEqual(packageChains("scripts/a.mjs", memory({ "scripts/a.mjs": importFrom("./gone.mjs") })),
    [["scripts/a.mjs", "scripts/gone.mjs", "<missing scripts/gone.mjs>"]]);
  assert.deepEqual(packageChains("scripts/a.mjs", memory({
    "scripts/a.mjs": importFrom("../src/leaf.ts"),
    "src/leaf.ts": "import type { T } from 'types-only'; export const leaf: number = 1;",
  })), []);
});

test("W1-T11255 criterion 2: a lazy package load passes and the #16275 fixture fails", () => {
  assert.deepEqual(violations({ "w.yml": workflow(command("lazy")) }, memory({ "scripts/lazy.mjs": [
    "import { createRequire } from 'node:module';",
    "export function f() { return createRequire(import.meta.url)('@swc/core'); }",
    "export async function g() { return await import('@swc/core'); }",
  ].join("\n") })), []);
  const original = readSource("scripts/mutation-ratchet.mjs");
  assert.ok(original !== null);
  // #16275 (ed34493940) had this static import. Imports hoist, so append it to a fixture
  // copy without moving the current script's shebang or depending on CI's shallow Git history.
  const at16275 = `${original}\nimport { parseSync } from '@swc/core';\n`;
  const read: Reader = (path) => path === "scripts/mutation-ratchet.mjs" ? at16275 : readSource(path);
  const workflows = { "ci.yml": workflow(command("mutation-ratchet")) };
  const found = violations(workflows, read);
  assert.deepEqual(found, [
    'ci.yml job gate step "mutation-ratchet" script scripts/mutation-ratchet.mjs: scripts/mutation-ratchet.mjs -> @swc/core',
  ]);
  assert.deepEqual(violations(workflows, readSource), [], "the current lazy implementation passes the same census");
});
