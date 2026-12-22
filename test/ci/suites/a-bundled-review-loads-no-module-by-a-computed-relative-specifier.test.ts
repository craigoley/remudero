// A child-entry bundle (scripts/build-child-entries.mjs) runs from dist/child-entries/, so an import() whose specifier
// is computed is left for runtime and resolved against the BUNDLE's directory. src/lib/review.ts loaded status.ts and
// escalate.ts that way (a computed specifier dodged a module cycle), and from 2026-11-03 the daemon's bundled review
// children failed every decision replay with ERR_MODULE_NOT_FOUND .../dist/child-entries/status.js, withholding
// verdicts. The two modules' functions are now injected by the callers that already import them.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, type AnyNode, type Program } from "acorn";
// @ts-expect-error The JavaScript loader has no declaration file.
import { loadOpsScopeReaderModules } from "#scripts/lib/ops-scope-tsx-modules.mjs";
import * as review from "#src/lib/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const requireFromHere = createRequire(import.meta.url);
const build = requireFromHere(join(REPO_ROOT, "scripts", "build-child-entries.mjs")) as {
  CHILD_ENTRIES: readonly { name: string; source: string }[];
  OUT_DIR: string;
  buildChildEntries(options: { outDir: string; layoutDir: string; workers: string[] }): Promise<{
    entries: { name: string; bundle: string }[];
  }>;
};
const esbuild = requireFromHere("esbuild") as typeof import("esbuild");

test("review links the author gate library and never its CLI entry", async () => {
  const result = await esbuild.build({
    absWorkingDir: REPO_ROOT, entryPoints: ["src/cli/commands/review.ts"],
    bundle: true, platform: "node", format: "esm", packages: "external", write: false, metafile: true,
  });
  const inputs = result.metafile!.inputs;
  assert.ok(inputs["scripts/lib/acceptance-author-gate-core.mjs"], "review links the gate core");
  const imports = inputs["src/cli/commands/review.ts"]!.imports;
  assert.equal(imports.some((entry) => entry.path === "scripts/acceptance-author-gate.mjs"), false);
  assert.equal(imports.some((entry) => entry.path === "scripts/lib/ops-scope-tsx-modules.mjs"), false);
  assert.ok(imports.some(
    (entry) => entry.path === "scripts/lib/acceptance-author-gate-core.mjs"), "the production caller imports the core");
});

test("the gate entry's loader returns the ops scope readers the source modules export", async () => {
  const modules = await loadOpsScopeReaderModules(REPO_ROOT);
  assert.deepEqual(Object.keys(modules).sort(),
    ["defaultOpsCatalogApi", "findTaskInCatalogs", "instanceStateDir", "planDestinationRepository"]);
  for (const [name, reader] of Object.entries(modules)) assert.equal(typeof reader, "function", name);
  await assert.rejects(loadOpsScopeReaderModules(join(REPO_ROOT, "no-such-checkout")), { code: "ERR_MODULE_NOT_FOUND" });
});

test("no child-entry bundle links the author gate entry", async () => {
  assert.ok(build.CHILD_ENTRIES.length > 0, "the production build declares child entries");
  const linked: string[] = [];
  for (const entry of build.CHILD_ENTRIES) {
    const result = await esbuild.build({
      absWorkingDir: REPO_ROOT, entryPoints: [entry.source],
      bundle: true, platform: "node", format: "esm", packages: "external", write: false, metafile: true,
    });
    const inputs = result.metafile!.inputs;
    if (inputs["scripts/lib/acceptance-author-gate-core.mjs"] !== undefined) linked.push(entry.name);
    assert.equal(inputs["scripts/acceptance-author-gate.mjs"], undefined, `${entry.name} links no gate CLI`);
    assert.equal(inputs["scripts/lib/ops-scope-tsx-modules.mjs"], undefined, `${entry.name} links no tsx loader`);
    assert.doesNotMatch(result.outputFiles[0]!.text, /\bloadOpsScopeReaderModules\b/, `${entry.name} carries no tsx loader`);
  }
  // Not every child runs the gate (check-proof does not); run-task does, so the sweep above saw a real caller.
  assert.ok(linked.includes("run-task"), `run-task links the gate library; linked: ${linked.join(", ")}`);
});

/** Each `import(<identifier>)` in a bundle whose identifier is assigned a relative string literal in that bundle. */
function computedRelativeImports(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\bimport\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
    const name = match[1]!;
    const bound = new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\s*=\\s*["'](\\.\\.?/[^"']*)["']`).exec(text);
    if (bound) found.push(`${name} = "${bound[1]}"`);
  }
  return found;
}

type Visit = (node: AnyNode, parent: AnyNode | undefined, ancestors: readonly AnyNode[]) => void;

function walk(node: AnyNode, visit: Visit, ancestors: AnyNode[] = []): void {
  visit(node, ancestors.at(-1), ancestors);
  ancestors.push(node);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (typeof child?.type === "string") walk(child as AnyNode, visit, ancestors);
    }
  }
  ancestors.pop();
}

/**
 * Each call that loads a TypeScript source (or a src/ path) by a literal specifier: through require, esbuild's
 * __require, or a createRequire(...) result. Parsed, so the same text inside a string or a comment is only data.
 */
function runtimeTypeScriptRequires(program: Program, text: string): { start: number; call: string }[] {
  // esbuild renames the import (createRequire21), so follow the import specifiers rather than the spelling.
  const factories = new Set(["createRequire"]);
  walk(program, (node) => {
    if (node.type === "ImportSpecifier" && node.imported.type === "Identifier" && node.imported.name === "createRequire") {
      factories.add(node.local.name);
    }
  });
  const isCreateRequireCall = (node: AnyNode | null | undefined): boolean => {
    if (node?.type !== "CallExpression") return false;
    const { callee } = node;
    if (callee.type === "Identifier") return factories.has(callee.name);
    return callee.type === "MemberExpression" && callee.property.type === "Identifier" && callee.property.name === "createRequire";
  };
  // Assignments count too: esbuild hoists a lazily wrapped module's `const r = createRequire(...)` to `var r; r = ...`.
  const requires = new Set(["require", "__require"]);
  walk(program, (node) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && isCreateRequireCall(node.init)) {
      requires.add(node.id.name);
    }
    if (node.type === "AssignmentExpression" && node.left.type === "Identifier" && isCreateRequireCall(node.right)) {
      requires.add(node.left.name);
    }
  });
  const found: { start: number; call: string }[] = [];
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const { callee } = node;
    if (!(callee.type === "Identifier" && requires.has(callee.name)) && !isCreateRequireCall(callee)) return;
    const [argument] = node.arguments;
    const specifier = argument?.type === "Literal" ? argument.value
      : argument?.type === "TemplateLiteral" && argument.expressions.length === 0 ? argument.quasis[0]!.value.cooked
      : undefined;
    if (typeof specifier === "string" && (/\.[cm]?ts$/.test(specifier) || /^\.\.?\/src\//.test(specifier))) {
      found.push({ start: node.start, call: text.slice(node.start, node.end) });
    }
  });
  return found;
}

/**
 * The one load a bundle may carry: the author gate's loadOpsScopeReaderModules, which only its tsx CLI reaches. It
 * stays exempt only while every use in the bundle proves that: the loader is the `??` fallback of
 * readOpsScopeAtMergeBase, every call of that reader passes the modules (sixth argument), and the reader's only other
 * use is the default of the gate's main(), itself called only behind isMainModule. Any other use ends the exemption.
 */
function inactiveStandaloneLoader(program: Program, text: string): { start: number; end: number } | undefined {
  const loaderName = /^loadOpsScopeReaderModules\d*$/;
  let loader: { name: string; start: number; end: number } | undefined;
  let main: string | undefined;
  walk(program, (node) => {
    if (node.type !== "FunctionDeclaration" || !node.id) return;
    if (loaderName.test(node.id.name)) loader = { name: node.id.name, start: node.start, end: node.end };
    if (/^main\d*$/.test(node.id.name) && text.slice(node.start, node.body.start).includes("readOpsScope = readOpsScopeAtMergeBase")) {
      main = node.id.name;
    }
  });
  if (!loader || !main) return;
  let reachable = false;
  walk(program, (node, parent, ancestors) => {
    if (node.type !== "Identifier" || ![loader!.name, "readOpsScopeAtMergeBase", main].includes(node.name)) return;
    if (parent?.type === "FunctionDeclaration" && parent.id === node) return;
    if (parent?.type === "CallExpression" && parent.callee.type === "Identifier" && /^__name\d*$/.test(parent.callee.name)) return;
    const called = parent?.type === "CallExpression" && parent.callee === node;
    if (node.name === loader!.name) {
      const fallback = ancestors.at(-2);
      if (called && fallback?.type === "LogicalExpression" && fallback.operator === "??" && fallback.right === parent) return;
    } else if (node.name === main) {
      const guarded = ancestors.some((above) => above.type === "IfStatement" && above.test.type === "CallExpression" &&
        above.test.callee.type === "Identifier" && /^isMainModule\d*$/.test(above.test.callee.name));
      if (called && guarded) return;
    } else {
      if (called && parent.arguments.length >= 6) return;
      if (parent?.type === "AssignmentPattern" && parent.right === node &&
          ancestors.some((above) => above.type === "FunctionDeclaration" && above.id?.name === main)) return;
    }
    reachable = true;
  });
  return reachable ? undefined : loader;
}

/** What the census refuses in one bundle, and what it exempts. Parsed once: the largest bundles are over 20 MB. */
function censusTypeScriptRequires(text: string): { refused: string[]; exempted: string[] } {
  const program = parse(text, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  const inactive = inactiveStandaloneLoader(program, text);
  const refused: string[] = [];
  const exempted: string[] = [];
  for (const { start, call } of runtimeTypeScriptRequires(program, text)) {
    (inactive && start >= inactive.start && start < inactive.end ? exempted : refused).push(call);
  }
  return { refused, exempted };
}

const refusedTypeScriptRequires = (text: string): string[] => censusTypeScriptRequires(text).refused;

test("W1-T16054 criterion 1: a TypeScript source loaded through createRequire or an external require is refused", async () => {
  // The text #21618 repaired, as the author gate still spells it, with nothing proving it unreachable.
  const historical = `
    const requireFromRepo = createRequire(join(REPO_ROOT, "package.json"));
    requireFromRepo("./src/lib/feedback.ts");
  `;
  assert.deepEqual(refusedTypeScriptRequires(historical), ['requireFromRepo("./src/lib/feedback.ts")']);
  // The author gate's shape: exempt while every use passes the modules, refused as soon as one does not.
  const gate = `${historical.replace(/^/, "function loadOpsScopeReaderModules() {")} }
    async function readOpsScopeAtMergeBase(a, b, c, d, e, modules) { return modules ?? loadOpsScopeReaderModules(); }
    function main(argv, { readOpsScope = readOpsScopeAtMergeBase } = {}) {}
    if (isMainModule(url)) { main(process.argv); }
    readOpsScopeAtMergeBase(a, b, c, d, e, modules);
  `;
  assert.deepEqual(censusTypeScriptRequires(gate), { refused: [], exempted: ['requireFromRepo("./src/lib/feedback.ts")'] });
  for (const use of [
    "readOpsScopeAtMergeBase(a, b, c);",
    "loadOpsScopeReaderModules();",
    "main([]);",
    "const reader = readOpsScopeAtMergeBase;",
  ]) {
    assert.deepEqual(refusedTypeScriptRequires(`${gate}\n${use}`), ['requireFromRepo("./src/lib/feedback.ts")'], use);
  }
  const result = await esbuild.build({
    stdin: { contents: `
      import { createRequire as makeRequire } from "node:module";
      const bound = makeRequire(import.meta.url);
      let later;
      later = makeRequire(import.meta.url);
      bound("./src/lib/feedback.ts");
      later("../src/lib/extensionless");
      makeRequire(import.meta.url)("./inline.ts");
      require("./external.ts");
      require("./external.mts");
      require("./external.cts");
    ` },
    external: ["./external.ts", "./external.mts", "./external.cts"],
    bundle: true, platform: "node", format: "esm", write: false,
  });
  assert.deepEqual(refusedTypeScriptRequires(result.outputFiles[0]!.text), [
    'bound("./src/lib/feedback.ts")',
    'later("../src/lib/extensionless")',
    'makeRequire(import.meta.url)("./inline.ts")',
    '__require("./external.ts")',
    '__require("./external.mts")',
    '__require("./external.cts")',
  ]);
});

test("every child-entry bundle carries no TypeScript require at all — W1-T16054 criterion 2: data paths and absolute URLs pass, as does every child-entry bundle", async () => {
  assert.deepEqual(refusedTypeScriptRequires(`
    const message = 'Unable to run require("./src/lib/feedback.ts")';
    const files = ["./src/lib/feedback.ts", "../src/lib/extensionless"];
    spawn("node", ["--import", "tsx", "scripts/diff-class.mjs", "./src/lib/feedback.ts"]);
    require("./scripts/diff-class.mjs");
    await import(pathToFileURL(path).href);
  `), []);
  // Positive control: the detector sees the defect's own shape and passes an absolute, runtime-built URL.
  assert.deepEqual(computedRelativeImports('const statusModule = "./status.js";\nawait import(statusModule);'),
    ['statusModule = "./status.js"']);
  assert.deepEqual(computedRelativeImports("const scriptUrl = pathToFileURL(p).href;\nawait import(scriptUrl);"), []);
  assert.ok(build.CHILD_ENTRIES.length > 0, "the build script names its child entries");
  const outdir = mkdtempSync(join(tmpdir(), "rmd-bundle-specifiers-"));
  try {
    const manifest = await build.buildChildEntries({ outDir: outdir, layoutDir: build.OUT_DIR, workers: [] });
    assert.deepEqual(manifest.entries.map((entry) => entry.name), build.CHILD_ENTRIES.map((entry) => entry.name));
    let exempted = 0;
    for (const entry of manifest.entries) {
      const text = readFileSync(join(outdir, entry.bundle), "utf8");
      assert.ok(text.length > 0, `${entry.name} bundled`);
      assert.deepEqual(computedRelativeImports(text), [],
        `${entry.name}'s bundle resolves these relative to dist/child-entries/ at runtime, where no such module exists`);
      const census = censusTypeScriptRequires(text);
      assert.deepEqual(census.exempted, [], `${entry.name} needs no exemption`);
      assert.deepEqual(census.refused, [],
        `${entry.name}'s bundle requires TypeScript source, which a bundled child has no loader for`);
      exempted += census.exempted.length;
    }
    // W1-T16377: the author gate's standalone loader is an `import()` now, so no real bundle carries a require of a
    // .ts path to exempt; criterion 1 above still drives the exemption on the loader's historical text.
    assert.equal(exempted, 0, "no bundle carries a createRequire() load of a TypeScript source, exempt or not");
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
});

test("a decision replay reads the required publisher through the reader its caller injects", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-replay-reader-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = "1234567890abcdef1234567890abcdef12345678";
  const prUrl = "https://github.com/acme/portal/pull/8";
  const input = review.reviewInputDigest(head, "## Acceptance\n- works — grep: x in src/app.ts\n");
  const ledgerPath = join(dir, "ledger.ndjson");
  appendLedger(ledgerPath, {
    run_id: "original", task_id: "PR-8", step: "review.posted", pr_url: prUrl, head_sha: head,
    review_input_digest: input, review_decision_digest: "v2:decision", state: "success", proof_exec: ["executed_pass"],
    decision_verdict: {
      state: "success", headSha: head, reviewerOutcome: "reviewer_completed", keywordOnly: false,
      criteria: [{ claim: "works", proof: "grep: x in src/app.ts", met: true, reason: "executed", proof_exec: "executed_pass" }],
      testTheater: false, summary: "immutable verdict", floorDegraded: false, capped: false, planOnly: false,
      decisionDisposition: "replayed", reviewDecisionDigest: "v2:decision",
    },
  });
  const branches: string[] = [];
  const binding = { contexts: [review.REVIEW_CONTEXT], checks: [{ context: review.REVIEW_CONTEXT, app_id: null }] };
  const result = await review.postReviewStatusGuarded({
    owner: "acme", repo: "portal", sha: head, state: "success", taskId: "PR-8", evidence: "executed",
    ledgerPath, runId: "replay", prUrl, reviewInputDigest: input, reviewDecisionDigest: "v2:decision",
    fetchLifecycle: () => ({ merged: false, closed: false, reviewInputDigest: input, baseRef: "main" }),
    fetchCurrentStatus: () => ({ state: "success", posterLogin: "human", posterType: "User" }) as review.ReviewStatusEntry,
    fetchPublisher: () => binding,
    // W1-T11443: a SUCCESS reads the head's status history first; this head has no prior FAILURE.
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    readRequiredContexts: async (owner, repo, branch, readText) => {
      branches.push(`${owner}/${repo}@${branch}`);
      await readText(["api", `repos/${owner}/${repo}/branches/${branch}/protection/required_status_checks`]);
      return { kind: "read" };
    },
    post: () => {},
  });
  assert.deepEqual(branches, ["acme/portal@main"], "the replay used the injected reader, not a module it loads itself");
  assert.equal(result.replayed, true, String(result.reason));
});
