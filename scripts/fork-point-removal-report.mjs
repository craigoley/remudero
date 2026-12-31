#!/usr/bin/env node
// Report only: compare committed trees; findings never refuse a branch.
// Usage: node scripts/fork-point-removal-report.mjs [main-ref] [branch-ref]
import { parseSync } from "@swc/core";
import { gitOrThrow } from "./lib/git.mjs";
import { isMainModule } from "./lib/argv.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";

export function exportedSymbols(source, path = "module.ts") {
  const symbols = new Set();
  const binding = (node) => {
    if (!node) return;
    if (node.type === "Identifier") symbols.add(node.value);
    else if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        binding(property.type === "AssignmentPatternProperty" ? property.key :
          property.type === "RestElement" ? property.argument : property.value);
      }
    } else if (node.type === "ArrayPattern") node.elements.forEach(binding);
    else if (node.type === "AssignmentPattern") binding(node.left);
    else if (node.type === "RestElement") binding(node.argument);
  };
  const tree = parseSync(source, {
    syntax: /\.[cm]?tsx?$/.test(path) ? "typescript" : "ecmascript",
    tsx: path.endsWith(".tsx"), jsx: path.endsWith(".jsx"), decorators: true,
  });
  for (const node of tree.body) {
    if (node.type === "ExportDeclaration") {
      const declaration = node.declaration;
      if (declaration.type === "VariableDeclaration") {
        for (const item of declaration.declarations) binding(item.id);
      } else binding(declaration.identifier ?? declaration.id);
    } else if (node.type === "ExportNamedDeclaration") {
      for (const specifier of node.specifiers) {
        symbols.add((specifier.exported ?? specifier.name ?? specifier.orig).value);
      }
    } else if (node.type === "ExportDefaultDeclaration" || node.type === "ExportDefaultExpression") {
      symbols.add("default");
    }
  }
  return symbols;
}

export function removedMainAdditions(base, main, branch, path) {
  const before = exportedSymbols(base, path);
  const added = exportedSymbols(main, path);
  const retained = exportedSymbols(branch, path);
  return [...added].filter((symbol) => !before.has(symbol) && !retained.has(symbol)).sort();
}

export function reportRemovals(mainRef = "origin/main", branchRef = "HEAD", root = REPO_ROOT, runGit = gitOrThrow) {
  const readGit = (args) => runGit(args, { cwd: root });
  const commit = (ref) => readGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  const main = commit(mainRef);
  const branch = commit(branchRef);
  const mergeBase = readGit(["merge-base", main, branch]);
  const paths = (ref) => new Set(readGit(["ls-tree", "-rz", "--name-only", ref]).split("\0").filter(Boolean));
  const basePaths = paths(mergeBase);
  const branchPaths = paths(branch);
  const changed = readGit(["diff", "--no-renames", "--name-only", "-z", main, branch, "--"]).split("\0").filter(Boolean);
  const findings = [];
  const unmeasured = [];
  const mainPaths = paths(main);
  for (const path of changed) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !mainPaths.has(path)) continue;
    const source = (ref, exists) => exists ? readGit(["show", `${ref}:${path}`]) : "";
    try {
      for (const symbol of removedMainAdditions(
        source(mergeBase, basePaths.has(path)), source(main, true), source(branch, branchPaths.has(path)), path,
      )) findings.push({ path, symbol });
    } catch (error) {
      unmeasured.push({ path, reason: String(error) });
    }
  }
  return { main, branch, mergeBase, findings, unmeasured };
}

if (isMainModule(import.meta.url)) {
  try {
    const [mainRef, branchRef, ...extra] = process.argv.slice(2);
    if (extra.length) throw new Error("usage: fork-point-removal-report.mjs [main-ref] [branch-ref]");
    console.log(JSON.stringify(reportRemovals(mainRef, branchRef), null, 2));
  } catch (error) {
    console.error(`fork-point-removal-report: ${String(error)}`);
    process.exitCode = 2;
  }
}
