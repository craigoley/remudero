import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The gate's own CLI runs under `node --import tsx`, whose ESM loader resolves these .ts paths at runtime. A bundled
 * caller cannot (no tsx loader), so `rmd review` passes the modules it links statically (W1-T14974:
 * src/cli/commands/review.ts's readOpsScopeForReview). Loaded on use, not at the top, so the gate's own module graph
 * is unchanged. W1-T16377: through `import()`, never a createRequire()-made `require` — a require compiles the src
 * graph a second time as CommonJS, and under coverage that plants `SF:src/lib/<define:import.meta>` (W1-T421).
 * @param {string} repoRoot
 * @returns {Promise<import("./acceptance-author-gate-core.mjs").OpsScopeReaderModules>}
 */
export async function loadOpsScopeReaderModules(repoRoot) {
  /** @param {string} name */
  const load = (name) => import(pathToFileURL(join(repoRoot, "src", "lib", `${name}.ts`)).href);
  return {
    instanceStateDir: (await load("feedback")).instanceStateDir,
    planDestinationRepository: (await load("plan-destination")).planDestinationRepository,
    findTaskInCatalogs: (await load("task-lookup")).findTaskInCatalogs,
    defaultOpsCatalogApi: (await load("ops-catalog-source")).defaultOpsCatalogApi,
  };
}

