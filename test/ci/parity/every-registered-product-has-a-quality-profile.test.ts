import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { ciDeclarationGaps, resolveProjectPreflight } from "#src/lib/ci-project-preflight.js";
import { parseTargetProfiles, targetProfileFor } from "#src/lib/target-profiles.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { INSTANCE_REGISTRY_FIXTURE } from "#test/helpers/registry-fixtures.js";

/** Registered instances whose checks do not come from a consumer profile, each with its reason. */
const NO_CONSUMER_PROFILE: Record<string, string> = {
  "craigoley/remudero": "core has its own preflight",
  "craigoley/remudero-ops": "the catalog runs its record lint (W1-T16310)",
};

/** What each product's own files said on 2026-12-24 (rogue-descent: 2026-12-30): the CI lines its profile has to find, by workflow file. */
const PRODUCTS: Record<string, { ci: Record<string, string[]>; scripts: Record<string, string>; runs: string[] }> = {
  "wild-trails": {
    ci: { "ci.yml": ["npm run lint", "npm test", "npm run build"] },
    scripts: { lint: "eslint .", test: "vitest run", build: "tsc && vite build" },
    runs: ["run lint", "run test -- --maxWorkers=1", "run build"],
  },
  "neon-drift": {
    ci: { "ci.yml": ["npm run lint", "npm test", "npm run build"] },
    scripts: { lint: "eslint .", test: "vitest run", build: "tsc && vite build" },
    runs: ["run lint", "run test -- --maxWorkers=1", "run build"],
  },
  "rogue-descent": {
    ci: { "ci.yml": ["npm run lint", "npm test", "npm run build"] },
    scripts: { lint: "eslint .", test: "vitest run", build: "tsc && vite build" },
    runs: ["run lint", "run test -- --maxWorkers=1", "run build"],
  },
  askthebot: {
    ci: { "ci.yml": ["npm run test", "npm run build"], "eslint.yml": ["npx eslint . --max-warnings 0"] },
    scripts: { lint: "eslint .", test: "vitest run", build: "next build" },
    runs: ["run lint -- --max-warnings 0", "run test -- --maxWorkers=1"],
  },
  "v0-word-archipelago": {
    ci: { "ci.yml": ["npx tsc --noEmit", "pnpm test", "pnpm lint"] },
    scripts: { lint: "eslint", test: "vitest run" },
    runs: ["run lint", "run test -- --maxWorkers=1"],
  },
  "oley-arcade": {
    ci: { "ci.yml": ["npx tsc --noEmit", "pnpm lint", "pnpm test", "pnpm build"] },
    scripts: { lint: "eslint", test: "vitest run" },
    runs: ["run lint", "run test -- --maxWorkers=1"],
  },
  "remudero-site": {
    ci: { "ci.yml": ["npm run typecheck", "npm run test:unit", "npm run build"] },
    scripts: { typecheck: "tsc --noEmit", "test:unit": "vitest run tests/unit" },
    runs: ["run typecheck", "run test:unit -- --maxWorkers=1"],
  },
};

function checkout(t: TestContext, repo: string, ci: Record<string, string[]>, scripts: Record<string, string>) {
  const f = gitRepo({ kind: "product-quality-profile" });
  t.after(() => f.cleanup());
  f.addRemote("origin", `https://github.com/craigoley/${repo}.git`);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(f.dir, path)), { recursive: true });
    writeFileSync(join(f.dir, path), text);
  };
  put("package.json", JSON.stringify({ scripts }));
  put("tsconfig.json", "{}");
  for (const [file, runs] of Object.entries(ci)) {
    put(`.github/workflows/${file}`, `jobs:\n  check:\n    steps:\n${runs.map((run) => `      - run: ${run}`).join("\n")}\n`);
  }
  for (const tool of ["eslint", "next", "tsc", "vite", "vitest"]) {
    put(`node_modules/.bin/${tool}`, "");
    chmodSync(join(f.dir, "node_modules/.bin", tool), 0o755);
  }
  return f.dir;
}

test("W1-T18748: every registered product instance has a quality profile", () => {
  const registry = parse(INSTANCE_REGISTRY_FIXTURE) as {
    instances: Record<string, { github_repo: string }>;
  };
  const repos = Object.values(registry.instances).map((row) => row.github_repo);
  assert.ok(repos.includes("craigoley/wild-trails"), "the registry was read");
  const missing = repos.filter((slug) => {
    const [owner, repo] = slug.split("/");
    return targetProfileFor(owner!, repo!)?.preflight?.kind !== "consumer";
  });
  // Equal, not a subset: an exception whose product has since got a profile must go.
  assert.deepEqual(missing.sort(), Object.keys(NO_CONSUMER_PROFILE).sort());
});

test("W1-T18748: each new profile resolves the commands its product's CI runs", (t) => {
  for (const [repo, product] of Object.entries(PRODUCTS)) {
    const result = resolveProjectPreflight(checkout(t, repo, product.ci, product.scripts));
    if (result.kind !== "consumer") assert.fail(`${repo}: ${JSON.stringify(result)}`);
    assert.deepEqual(result.commands.map((c) => c.args.join(" ")), product.runs, repo);
  }
});

test("W1-T18748: a CI line the profile names must still be in the product's workflows", (t) => {
  for (const [repo, file, line] of [
    ["wild-trails", "ci.yml", "npm test"],
    ["askthebot", "eslint.yml", "npx eslint . --max-warnings 0"],
    ["v0-word-archipelago", "ci.yml", "pnpm lint"],
  ] as const) {
    const product = PRODUCTS[repo]!;
    const ci = { ...product.ci, [file]: [...product.ci[file]!.filter((run) => run !== line), "true"] };
    const result = resolveProjectPreflight(checkout(t, repo, ci, product.scripts));
    assert.equal(result.kind, "unavailable");
    assert.ok(result.kind === "unavailable" && result.reason.includes(`CI declaration missing: ${line}`), JSON.stringify(result));
  }
  // Without a named line the rule is as before: only `npm run <script>` declares a script.
  assert.deepEqual(ciDeclarationGaps("jobs:\n  a:\n    steps:\n      - run: npm test\n", ["test"]), ["test"]);
});

test("W1-T18748: a profile may name a CI line only for a script it declares", () => {
  const file = JSON.parse(readFileSync(join(REPO_ROOT, "contracts/target-profiles.json"), "utf8"));
  file.targets.find((row: { repo: string }) => row.repo === "wild-trails").preflight.ciCommands.audit = "npm audit";
  assert.throws(() => parseTargetProfiles(JSON.stringify(file)), /undeclared script: audit/);
  const path = structuredClone(file);
  delete path.targets.find((row: { repo: string }) => row.repo === "wild-trails").preflight.ciCommands.audit;
  path.targets.find((row: { repo: string }) => row.repo === "askthebot").preflight.ciWorkflows = ["../eslint.yml"];
  assert.throws(() => parseTargetProfiles(JSON.stringify(path)));
});
