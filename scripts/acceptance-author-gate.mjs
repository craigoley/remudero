#!/usr/bin/env node
// Author-time acceptance CLI: reads the pull_request event at GITHUB_EVENT_PATH or --event-path.
import { isMainModule } from "./lib/argv.mjs";
import { REPO_ROOT, main as coreMain, readOpsScopeWithModules } from "./lib/acceptance-author-gate-core.mjs";
import { loadOpsScopeReaderModules } from "./lib/ops-scope-tsx-modules.mjs";

export * from "./lib/acceptance-author-gate-core.mjs";

/** @param {string} taskId @param {string} mergeBase @param {string} root
 * @param {string | undefined} [stateDir]
 * @param {import("../src/lib/ops-catalog-source.ts").OpsCatalogApi | undefined} [api]
 * @param {import("./lib/acceptance-author-gate-core.mjs").OpsScopeReaderModules | undefined} [modules] */
export async function readOpsScopeAtMergeBase(taskId, mergeBase, root, stateDir, api, modules) {
  return readOpsScopeWithModules(taskId, mergeBase, root, stateDir, api,
    modules ?? await loadOpsScopeReaderModules(REPO_ROOT));
}

/** @param {string[]} argv
 * @param {{ root?: string, readOpsScope?: import("./lib/acceptance-author-gate-core.mjs").OpsScopeReader }} [options] */
export function main(argv, { readOpsScope = readOpsScopeAtMergeBase, ...options } = {}) {
  return coreMain(argv, { ...options, readOpsScope });
}

// Only run when executed directly (`node scripts/acceptance-author-gate.mjs ...`), never on import.
// No top-level await: CommonJS importers (src/run-task.ts through tsx's require) cannot load an
// async module. The pending ops lookup keeps the process alive until its verdict sets exitCode.
if (isMainModule(import.meta.url)) {
  // A rejected lookup or verdict is an unhandled rejection: the process exits 1, as a thrown synchronous gate did.
  main(process.argv.slice(2));
}
