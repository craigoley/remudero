// @census-reads: .github/workflows/ scripts/ src/ packages/
// @source-text-subject: workflow commands and their static import closures are this census's subject.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules, stripTypeScriptTypes } from "node:module";
import { join, posix } from "node:path";
import { test } from "node:test";
import { parse as parseModule } from "acorn";
import { parse as parseYaml, stringify } from "yaml";
// @ts-ignore the executable .mjs module has no declaration file.
import * as precheck from "#scripts/census-precheck.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { id?: string; name?: string; if?: unknown; run?: string };
type Run = { workflow: string; job: string; step: string; script: string };
type Reader = (path: string) => string | null;
type Gate = { ref: string; value: string; equal: boolean };
const SUITE = "test/rules/a-script-ci-runs-before-npm-ci-imports-only-builtins.test.ts";
const BUILTINS = new Set(builtinModules);
const INSTALL = ["npm", "ci"].join(" ");

function condition(value: unknown): Gate | null {
  const text = String(value ?? "").trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1").trim();
  const match = /^(steps\.[\w-]+\.outputs\.[\w-]+)\s*(==|!=)\s*(['"])([^'"]+)\3$/.exec(text);
  return match ? { ref: match[1], value: match[4], equal: match[2] === "==" } : null;
}

// Recognize simple shell equality guards and the early-exit fast lane used by CI. Unknown
// guards contribute no guarantee; they never exempt a script from the import census.
function shellLines(text: string): { text: string; gates: Gate[] }[] {
  const bindings = new Map<string, string>();
  const stack: { gate: Gate | null; exits: boolean }[] = [];
  const required: Gate[] = [];
  return text.split("\n").map((text) => {
    const line = text.trim();
    const assignment = /^(\w+)=/.exec(line);
    if (assignment) {
      bindings.delete(assignment[1]);
      const binding = /^\w+="\$\{\{\s*(steps\.[\w-]+\.outputs\.[\w-]+)\s*\}\}"$/.exec(line);
      if (binding && stack.length === 0) bindings.set(assignment[1], binding[1]);
    }
    if (/^if\b/.test(line)) {
      const match = /^if \[ "([^"]+)" (=|==|!=) "([^"]+)" \]; then$/.exec(line);
      const ref = match && (bindings.get(match[1].replace(/^\$/, ""))
        ?? /^\$\{\{\s*(steps\.[\w-]+\.outputs\.[\w-]+)\s*\}\}$/.exec(match[1])?.[1]);
      stack.push({ gate: ref && match ? { ref, value: match[3], equal: match[2] !== "!=" } : null, exits: false });
    } else if (/^(?:else|elif)\b/.test(line)) {
      // Keep both branches in the census unless their own conditions prove installation.
      if (stack.length) stack[stack.length - 1] = { gate: null, exits: false };
    } else if (line === "exit 0" && stack.length === 1) {
      stack[0].exits = true;
    } else if (line === "fi") {
      const closed = stack.pop();
      if (closed?.exits && closed.gate) required.push({ ...closed.gate, equal: !closed.gate.equal });
    }
    return { text, gates: [...required, ...stack.flatMap(({ gate }) => gate ? [gate] : [])] };
  });
}

function preInstallRuns(workflow: string, text: string): Run[] {
  const jobs = (parseYaml(text) as { jobs?: Record<string, { steps?: Step[] }> } | null)?.jobs ?? {};
  const runs: Run[] = [];
  for (const [job, body] of Object.entries(jobs)) {
    const steps = body.steps ?? [];
    // Match the command, not a comment or an echo describing a skipped install.
    const install = steps.findIndex((s) => /^\s*npm\s+ci\b/m.test(s.run ?? ""));
    const installText = steps[install]?.run ?? "";
    const beforeInstall = installText.slice(0, installText.search(/^\s*npm\s+ci\b/m));
    const canSkip = install >= 0 && (steps[install].if !== undefined
      || /\bexit\s+0\b/.test(beforeInstall));
    const installLines = shellLines(installText);
    const installLine = installLines.findIndex((line) => /^\s*npm\s+ci\b/.test(line.text));
    const installIf = condition(steps[install]?.if);
    const shellGates = installLines[installLine]?.gates ?? [];
    const installGates = [...(installIf ? [installIf] : []), ...shellGates];
    const modeled = (steps[install]?.if === undefined || installIf !== null)
      && (beforeInstall.match(/\bexit\s+0\b/g) ?? []).length === shellGates.length;
    const impliesInstall = (gates: Gate[], index: number, seen = new Set<number>()): boolean => {
      const implied = [...gates];
      for (const gate of implied) {
        // A nonempty output requires its earlier producer to have run. Follow that producer's
        // if: as well, so trigger.matched implies the classify guard without naming either job.
        if (!gate.equal || !gate.value) continue;
        const producer = steps.findIndex((step) => step.id === gate.ref.split(".")[1]);
        if (producer < 0 || producer >= index || seen.has(producer)) continue;
        seen.add(producer);
        const producerIf = condition(steps[producer].if);
        if (producerIf) implied.push(producerIf);
      }
      return modeled && installGates.length > 0 && installGates.every((needed) => implied.some((gate) =>
        gate.ref === needed.ref && gate.value === needed.value && gate.equal === needed.equal));
    };
    steps.forEach((step, i) => {
      const stepIf = condition(step.if);
      shellLines(step.run ?? "").forEach((line, n) => {
        const afterInstall = install >= 0 && (i > install || (i === install && n > installLine));
        if (afterInstall && (!canSkip || impliesInstall([...(stepIf ? [stepIf] : []), ...line.gates], i))) return;
        for (const match of line.text.matchAll(/(?<![\w.-])node\s+((?:--[\w-]+\s+)*)scripts\/([\w./-]+\.mjs)\b/g)) {
          if (/--(?:import|loader|experimental-loader)\b/.test(match[1])) continue;
          runs.push({ workflow, job, step: step.name ?? `step ${i + 1}`, script: `scripts/${match[2]}` });
        }
      });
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

// Read from disk: this suite's precheck row is gitFree, and repoSnapshot spawns git.
const readSource: Reader = (path) => existsSync(join(REPO_ROOT, path)) ? readFileSync(join(REPO_ROOT, path), "utf8") : null;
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
  assert.ok(runs.some((r) => r.job === "mutation-ratchet" && r.script === "scripts/diff-class.mjs"),
    "the census must include the classifier before the shell fast lane");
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
    "node --experimental-loader tsx scripts/loaded.mjs", `node --${["expose", "internals"].join("-")} scripts/plain.mjs`,
    'RESULT="$(node scripts/substitution.mjs)"', "node scripts/another.mjs && node scripts/last.mjs",
  ].join("\n") })), ["scripts/plain.mjs", "scripts/substitution.mjs", "scripts/another.mjs", "scripts/last.mjs"]);
  assert.deepEqual(preInstallRuns("w.yml", stringify({ jobs: { reusable: { uses: "./reusable.yml" } } })), []);
});

test("matching step and shell guards require installation; missing and different guards stay in the census", () => {
  const gate = "steps.diff.outputs.changed == 'true'";
  const scripts = (...steps: Step[]) => preInstallRuns("w.yml", workflow(...steps)).map((run) => run.script);
  const install = { run: INSTALL, if: `\${{ ${gate} }}` };
  assert.deepEqual(scripts({ ...command("before"), if: gate }, install,
    { ...command("installed"), if: gate }, command("unguarded"),
    { ...command("different"), if: "steps.other.outputs.changed == 'true'" },
    { ...command("opposite"), if: "steps.diff.outputs.changed != 'true'" },
    { ...command("unknown"), if: "always()" }),
  ["scripts/before.mjs", "scripts/unguarded.mjs", "scripts/different.mjs", "scripts/opposite.mjs", "scripts/unknown.mjs"]);
  assert.deepEqual(scripts(install, { run: [
    'if [ "${{ steps.diff.outputs.changed }}" = "true" ]; then',
    "  node scripts/installed.mjs", "else", "  node scripts/unguarded.mjs", "fi",
    'if [ "${{ steps.other.outputs.changed }}" = "true" ]; then',
    "  node scripts/different.mjs", "fi",
  ].join("\n") }), ["scripts/unguarded.mjs", "scripts/different.mjs"]);
  assert.deepEqual(scripts({ run: INSTALL, if: "always() && " + gate }, { ...command("unknown-install"), if: gate }),
    ["scripts/unknown-install.mjs"], "a partially understood install condition grants no exemption");
  assert.deepEqual(scripts({ run: `node scripts/before.mjs\n${INSTALL}\nnode scripts/after.mjs` }),
    ["scripts/before.mjs"], "commands before installation in the install step are also checked");
});

test("a nonempty output follows its producer's install guard, while unguarded producers and empty outputs do not", () => {
  const install = { run: [
    'CLASS="${{ steps.classify.outputs.class }}"',
    'if [ "$CLASS" != "SOURCE" ]; then', "  exit 0", "fi", INSTALL,
  ].join("\n") };
  const trigger = { id: "trigger", if: "steps.classify.outputs.class == 'SOURCE'", run: "echo matched=true >> $GITHUB_OUTPUT" };
  const consumer = { ...command("package"), if: "steps.trigger.outputs.matched == 'true'" };
  const check = (producer: Step, step: Step) => violations({ "w.yml": workflow(install, producer, step) },
    memory({ "scripts/package.mjs": importFrom("installed-package") }));
  assert.deepEqual(check(trigger, consumer), []);
  for (const [producer, step] of [
    [{ ...trigger, if: undefined }, consumer],
    [{ ...trigger, if: "steps.other.outputs.class == 'SOURCE'" }, consumer],
    [trigger, { ...consumer, if: undefined }],
    [trigger, { ...consumer, if: "steps.trigger.outputs.matched == ''" }],
    [trigger, { ...consumer, if: "steps.trigger.outputs.matched != 'false'" }],
  ] as [Step, Step][]) {
    assert.deepEqual(check(producer, step), [
      'w.yml job gate step "package" script scripts/package.mjs: scripts/package.mjs -> installed-package',
    ]);
  }
});

test("real workflow guards are load-bearing for the post-install package scripts", () => {
  const path = ".github/workflows/ci.yml";
  const doc = parseYaml(readSource(path)!) as { jobs: Record<string, { steps: Step[] }> };
  for (const job of ["mutation-ratchet", "mutation-ratchet-shard"]) {
    const trigger = doc.jobs[job].steps.find((step) => step.id === "trigger")!;
    assert.ok(trigger.if);
    trigger.if = undefined;
  }
  const guard = doc.jobs["workflow-guard-mutation"].steps.find((step) => step.run?.includes("node scripts/workflow-guard-mutation-ratchet.mjs"))!;
  guard.run = guard.run!.replace('if [ "${{ steps.diff.outputs.changed }}" = "true" ]; then', 'if [ "unguarded" = "unguarded" ]; then');
  const found = violations({ [path]: stringify(doc) }, readSource);
  assert.equal(found.length, 10, "removing the runtime gates must restore all ten package violations");
  assert.ok(found.some((line) => line.includes("workflow-guard-mutation-ratchet.mjs -> @swc/core")));
  assert.ok(found.some((line) => line.includes("mutation-split.mjs -> @stryker-mutator/instrumenter")));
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
  const script = "scripts/mutation-ratchet.mjs";
  const workflows = { "ci.yml": workflow(command("mutation-ratchet")) };
  const throughPrecheck = (read: Reader) => {
    let asked = false;
    const result = precheck.evaluateAdmittedCensusSuites({
      changed: [script], loadMembers: () => [], readBase: () => null,
      readHead: (path: string) => path === SUITE ? "" : read(path),
      runSuites: (files: string[]) => {
        if (!files.includes(SUITE)) return [];
        asked = true;
        return violations(workflows, read).length > 0 ? [SUITE] : [];
      },
    });
    assert.equal(result.unmeasured, null);
    assert.equal(asked, true, "an import edit must run this census before the push");
    return result.violations;
  };
  const lazy = memory({ [script]: [
    "import { createRequire } from 'node:module';",
    "export function f() { return createRequire(import.meta.url)('@swc/core'); }",
    "export async function g() { return await import('@swc/core'); }",
  ].join("\n") });
  assert.deepEqual(throughPrecheck(lazy), []);
  const original = readSource(script);
  assert.ok(original !== null);
  // #16275 (ed34493940) had this static import. Imports hoist, so append it to a fixture
  // copy without moving the current script's shebang or depending on CI's shallow Git history.
  const at16275 = `${original}\nimport { parseSync } from '@swc/core';\n`;
  const read: Reader = (path) => path === script ? at16275 : readSource(path);
  const found = violations(workflows, read);
  assert.deepEqual(found, [
    'ci.yml job gate step "mutation-ratchet" script scripts/mutation-ratchet.mjs: scripts/mutation-ratchet.mjs -> @swc/core',
  ]);
  const refused = throughPrecheck(read);
  assert.equal(refused.length, 1);
  assert.ok(refused[0].startsWith(`census-suite: ${SUITE} fails`), "the regression must reach the precheck refusal");
  assert.deepEqual(throughPrecheck(readSource), [], "the current lazy implementation passes the same census");
});

test("precheck asks the census when a lazy package import becomes static", () => {
  const script = "scripts/mutation-ratchet.mjs";
  const lazy = "export async function load() { return await import('@swc/core'); }";
  for (const eager of [importFrom("@swc/core"), "import { parseSync } from '@swc/core';",
    exportFrom("@swc/core")]) {
    const asked: string[] = [];
    const result = precheck.evaluateAdmittedCensusSuites({
      changed: [script], loadMembers: () => [],
      readBase: (path: string) => path === script ? lazy : null,
      readHead: (path: string) => path === SUITE ? "" : path === script ? eager : null,
      runSuites: (files: string[]) => { asked.push(...files); return []; },
    });
    assert.equal(result.unmeasured, null);
    assert.ok(asked.includes(SUITE), "a human edit hoisting a package load must ask the census");
    assert.deepEqual(packageChains(script, memory({ [script]: eager })), [[script, "@swc/core"]]);
  }
});
