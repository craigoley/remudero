// A child-entry bundle (scripts/build-child-entries.mjs) runs from dist/child-entries/, so an import() whose specifier
// is computed is left for runtime and resolved against the BUNDLE's directory. src/lib/review.ts loaded status.ts and
// escalate.ts that way (a computed specifier dodged a module cycle), and from 2026-11-03 the daemon's bundled review
// children failed every decision replay with ERR_MODULE_NOT_FOUND .../dist/child-entries/status.js, withholding
// verdicts. The two modules' functions are now injected by the callers that already import them.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parse, tokenizer, type AnyNode } from "acorn";
import * as review from "#src/lib/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const requireFromHere = createRequire(import.meta.url);
const { isMainModule } = requireFromHere("#scripts/lib/argv.mjs") as {
  isMainModule(moduleUrl: string, argv1: string): boolean;
};
const build = requireFromHere(join(REPO_ROOT, "scripts", "build-child-entries.mjs")) as {
  CHILD_ENTRIES: readonly { name: string; source: string }[];
  OUT_DIR: string;
  buildChildEntries(options: { outDir: string; layoutDir: string; workers: string[] }): Promise<{
    entries: { name: string; bundle: string }[];
  }>;
};
const esbuild = requireFromHere("esbuild") as typeof import("esbuild");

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

function runtimeTypeScriptRequires(text: string, inactive?: { start: number; end: number }): string[] {
  const bundle = parse(text, { ecmaVersion: "latest", sourceType: "module" });
  const createRequireNames = new Set<string>();
  for (const statement of bundle.body) {
    if (statement.type !== "ImportDeclaration" || !["node:module", "module"].includes(String(statement.source.value))) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier" && specifier.imported.name === "createRequire") {
        createRequireNames.add(specifier.local.name);
      }
    }
  }

  function isCreateRequireCall(node: AnyNode | null | undefined): boolean {
    return node?.type === "CallExpression" && node.callee.type === "Identifier" && createRequireNames.has(node.callee.name);
  }

  // esbuild hoists require bindings used by wrapped ESM modules, then assigns them inside
  // init_* functions. Collect those assignments for the whole bundle before checking calls.
  const assignedRequireNames = new Set<string>();
  function collectRequireAssignments(value: unknown): void {
    if (Array.isArray(value)) {
      for (const child of value) collectRequireAssignments(child);
      return;
    }
    if (value === null || typeof value !== "object" || !("type" in value)) return;
    const node = value as AnyNode;
    if (node.type === "AssignmentExpression" && node.left.type === "Identifier" && isCreateRequireCall(node.right)) {
      assignedRequireNames.add(node.left.name);
    }
    for (const child of Object.values(node)) collectRequireAssignments(child);
  }
  collectRequireAssignments(bundle);

  const found: string[] = [];
  type RequireBinding = (name: string) => boolean;
  function visit(value: unknown, isBoundRequire: RequireBinding): void {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, isBoundRequire);
      return;
    }
    if (value === null || typeof value !== "object" || !("type" in value)) return;
    const node = value as AnyNode;
    if (inactive && node.type === "FunctionDeclaration" && node.start === inactive.start && node.end === inactive.end) return;
    if (node.type === "Program" || node.type === "BlockStatement") {
      const locals = new Map<string, boolean>();
      for (const statement of node.body) {
        if (statement.type !== "VariableDeclaration") continue;
        for (const declaration of statement.declarations) {
          if (declaration.id.type === "Identifier") {
            locals.set(declaration.id.name, isCreateRequireCall(declaration.init) || assignedRequireNames.has(declaration.id.name));
          }
        }
      }
      if (locals.size > 0) {
        const outerBinding = isBoundRequire;
        isBoundRequire = (name) => locals.get(name) ?? outerBinding(name);
      }
    }
    if (node.type === "CallExpression") {
      const { callee } = node;
      const [specifier] = node.arguments;
      if (specifier?.type === "Literal" && typeof specifier.value === "string" &&
          (/\.[cm]?ts$/.test(specifier.value) || /^\.\.?\/src\//.test(specifier.value))) {
        // esbuild emits __require for a CommonJS require that remains external in an ESM bundle.
        const namedRequire = callee.type === "Identifier" &&
          (callee.name === "require" || callee.name === "__require" || isBoundRequire(callee.name));
        if (namedRequire || isCreateRequireCall(callee)) found.push(text.slice(node.start, node.end));
      }
    }
    for (const child of Object.values(node)) visit(child, isBoundRequire);
  }
  visit(bundle, () => false);
  return found;
}

// The gate's standalone CLI can reach this fallback under tsx. In the actual bundle, its main-module
// guard compares the gate's source URL to the child entry's source path, and the review call
// supplies a non-null modules object. Check every emitted reference before marking the fallback inactive.
function inactiveStandaloneLoader(text: string, source: string): { start: number; end: number } | undefined {
  const fallback = /^function (loadOpsScopeReaderModules\d*)\(\) \{[\s\S]*?^\}/m.exec(text);
  if (!fallback) return;
  const loader = fallback[1]!;
  const reader = "readOpsScopeAtMergeBase";
  const main = new RegExp(`^function (main\\d*)\\([^\\n]*readOpsScope = ${reader} \\} = \\{\\}\\) \\{`, "m").exec(text)?.[1];
  const gateUrl = /^ *(?:var )?(\w+) = new URL\("\.\.\/\.\.\/scripts\/acceptance-author-gate\.mjs", __rmd_bundle_url\)\.href;$/m.exec(text)?.[1];
  const entryPath = join(REPO_ROOT, source);
  const gateSourceUrl = pathToFileURL(join(REPO_ROOT, "scripts/acceptance-author-gate.mjs")).href;
  const entryRelativePath = relative(join(REPO_ROOT, build.OUT_DIR), entryPath);
  if (!main || !gateUrl || isMainModule(gateSourceUrl, entryPath) || !text.includes(
    `\nprocess.argv[1] = __rmd_fileURLToPath(new URL(${JSON.stringify(entryRelativePath)}, __rmd_bundle_url));\n`,
  )) return;

  const references = new Map([[loader, [] as number[]], [reader, [] as number[]], [main, [] as number[]]]);
  for (const token of tokenizer(text, { ecmaVersion: "latest", sourceType: "module" })) {
    if (token.type.label === "name" && "value" in token && typeof token.value === "string") {
      references.get(token.value)?.push(token.start);
    }
  }
  function hasOnlyReferences(name: string, contexts: string[]): boolean {
    const known = contexts.map((context) => new RegExp(context, "dm").exec(text)?.indices?.[1]?.[0]);
    const actual = references.get(name)!;
    return actual.length === known.length && actual.every((position) => known.includes(position));
  }
  if (hasOnlyReferences(loader, [
    `^function (${loader})\\(\\)`, `__name\\((${loader}),`,
    `^  return readOpsScopeFromSharedCatalog\\([^\\n]*, modules \\?\\? (${loader})\\(\\)\\);`,
  ]) && hasOnlyReferences(reader, [
    `^async function (${reader})\\([^\\n]*, modules\\) \\{`, `__name\\((${reader}),`,
    `^function ${main}\\([^\\n]*readOpsScope = (${reader}) \\} = \\{\\}\\) \\{`,
    `^  return (${reader})\\(\\n(?:    \\w+,\\n){5}    \\{[^\\n]+\\}\\n  \\);`,
  ]) && hasOnlyReferences(main, [
    `^function (${main})\\(`, `__name\\((${main}),`,
    `^ *if \\(isMainModule\\(${gateUrl}\\)\\) \\{\\n +(${main})\\(process\\.argv\\.slice\\(2\\)\\);`,
  ])) {
    return { start: fallback.index, end: fallback.index + fallback[0].length };
  }
}

test("W1-T16054 criterion 1: detects createRequire calls and external requires of TypeScript sources", async () => {
  const historicalLoad = `
    const requireFromRepo = createRequire(join(REPO_ROOT, "package.json"));
    requireFromRepo("./src/lib/feedback.ts");
  `;
  assert.deepEqual(runtimeTypeScriptRequires(`
    import { createRequire } from "node:module";
    ${historicalLoad}
  `), ['requireFromRepo("./src/lib/feedback.ts")']);
  const result = await esbuild.build({
    stdin: { contents: `
      import { createRequire, createRequire as makeRequire } from "node:module";
      ${historicalLoad}
      makeRequire(join(REPO_ROOT, "package.json"))("./src/lib/feedback.ts");
      makeRequire(import.meta.url)("../src/lib/extensionless");
      require("./external.ts");
      require("./external.mts");
      require("./external.cts");
    ` },
    external: ["./external.ts", "./external.mts", "./external.cts"],
    bundle: true, platform: "node", format: "esm", write: false,
  });
  assert.deepEqual(runtimeTypeScriptRequires(result.outputFiles[0]!.text), [
    'requireFromRepo("./src/lib/feedback.ts")',
    'makeRequire(join(REPO_ROOT, "package.json"))("./src/lib/feedback.ts")',
    'makeRequire(import.meta.url)("../src/lib/extensionless")',
    '__require("./external.ts")',
    '__require("./external.mts")',
    '__require("./external.cts")',
  ]);

  const wrapped = await esbuild.build({
    stdin: { contents: `
      export async function load() { return import("./lazy.js"); }
    `, resolveDir: REPO_ROOT },
    bundle: true, platform: "node", format: "esm", write: false,
    plugins: [{ name: "lazy-control", setup(plugin) {
      plugin.onResolve({ filter: /^\.\/lazy\.js$/ }, () => ({ path: "lazy", namespace: "lazy-control" }));
      plugin.onLoad({ filter: /.*/, namespace: "lazy-control" }, () => ({
        contents: `import { createRequire } from "node:module"; const requireFromRepo = createRequire(import.meta.url); export default requireFromRepo("./src/lib/feedback.ts");`,
        loader: "js",
      }));
    } }],
  });
  assert.match(wrapped.outputFiles[0]!.text, /require\w*\s*=\s*createRequire/,
    "the control exercises esbuild's hoisted __esm assignment form");
  const wrappedHits = runtimeTypeScriptRequires(wrapped.outputFiles[0]!.text);
  assert.equal(wrappedHits.length, 1, `wrapped TypeScript require detected: ${wrappedHits.join(", ")}`);
  assert.match(wrappedHits[0]!, /\("\.\/src\/lib\/feedback\.ts"\)$/);

  // Reproduce the reviewed producer's real call site, changing only its emitted require argument.
  // ci-parity.ts is bundled into run-task with a hoisted createRequire binding; this catches a
  // detector that handles a synthetic wrapper but misses the producer used in #21618.
  const dir = mkdtempSync(join(tmpdir(), "rmd-reviewed-producer-"));
  try {
    const manifest = await build.buildChildEntries({ outDir: dir, layoutDir: build.OUT_DIR, workers: [] });
    const runTask = manifest.entries.find((entry) => entry.name === "run-task");
    assert.ok(runTask, "the production run-task child entry is built");
    const productionBundle = readFileSync(join(dir, runTask.bundle), "utf8");
    const reviewedCall = /((?:__require|require\w*)\s*\(\s*)["']\.\.\/\.\.\/scripts\/pure-test-pool\.mjs["'](\s*\))/;
    assert.match(productionBundle, reviewedCall, "the named producer call is present in the emitted bundle");
    const mutatedProducer = productionBundle.replace(reviewedCall, '$1"../../src/lib/feedback.ts"$2');
    assert.notEqual(mutatedProducer, productionBundle, "the producer's external require was mutated");
    assert.ok(runtimeTypeScriptRequires(mutatedProducer).some((call) => call.includes("../../src/lib/feedback.ts")),
      "the production createRequire result is tracked when an external require names TypeScript source");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T16054 criterion 2: allows TypeScript paths as data and checks every child-entry bundle", async () => {
  assert.deepEqual(runtimeTypeScriptRequires(`
    const message = 'Unable to run require("./src/lib/feedback.ts")';
    const files = ["./src/lib/feedback.ts", "../src/lib/extensionless"];
    spawn("node", ["--import", "tsx", "scripts/diff-class.mjs", "./src/lib/feedback.ts"]);
    const scriptUrl = pathToFileURL(p).href;
    await import(scriptUrl);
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
    for (const [index, entry] of manifest.entries.entries()) {
      const text = readFileSync(join(outdir, entry.bundle), "utf8");
      const source = build.CHILD_ENTRIES[index]!.source;
      assert.ok(text.length > 0, `${entry.name} bundled`);
      assert.deepEqual(computedRelativeImports(text), [],
        `${entry.name}'s bundle resolves these relative to dist/child-entries/ at runtime, where no such module exists`);
      const inactive = inactiveStandaloneLoader(text, source);
      assert.deepEqual(runtimeTypeScriptRequires(text, inactive), [],
        `${entry.name}'s bundle requires TypeScript source that is unavailable to the bundled child at runtime`);
      if (inactive) {
        const withoutModules = `${text}\nreadOpsScopeAtMergeBase("W1-T16054", "base", process.cwd());\n`;
        assert.equal(inactiveStandaloneLoader(withoutModules, source), undefined,
          "another caller that omits the static modules makes the standalone loader reachable");
      }
    }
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
