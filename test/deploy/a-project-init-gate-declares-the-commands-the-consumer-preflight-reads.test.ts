import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { ciDeclarationGaps, resolveProjectPreflight } from "#src/lib/ci-project-preflight.js";
import { buildProjectInit, type Profile } from "#src/lib/project-init.js";
import { targetProfileFor } from "#src/lib/target-profiles.js";
import { gitRepo } from "#test/helpers/git-repo.js";

function generatedCi(profile: Profile): string {
  return buildProjectInit({
    owner: "craigoley", repo: "remudero-console", profile,
    baselines: { coveragePct: 80, branchesPct: 80, mutationScorePct: 80, dupPct: 2 },
  }).workflows["ci.yml"]!;
}

const tsProfiles = ["ts-node", "ts-web"] as const;
for (const profile of tsProfiles) {
  test(`W1-T16292 criterion 1: ${profile} generates the required CI commands`, () => {
    const ci = parseYaml(generatedCi(profile)) as { jobs: Record<string, { steps: { run?: string }[] }> };
    const runs = Object.values(ci.jobs).flatMap(job => job.steps.map(step => step.run));
    assert.ok(runs.includes("npm run typecheck"));
    assert.ok(runs.includes("npm run test:unit"));
    assert.ok(!runs.includes("npx tsc -p tsconfig.json --noEmit"));
    assert.ok(!runs.includes("npm test"));
    if (profile === "ts-web") assert.ok(runs.includes("npm run build --if-present"));
  });
}

test("W1-T16292 criterion 2: preflight recognizes the generated commands and rejects the old declarations", () => {
  const scripts = ["typecheck", "test:unit"];
  const legacyCi = `
jobs:
  ci:
    steps:
      - run: npx tsc -p tsconfig.json --noEmit
      - run: npm test
`;
  assert.deepEqual(ciDeclarationGaps(legacyCi, scripts), scripts);
  const multilineCi = `
jobs:
  check:
    steps:
      - run: |
          echo preparing
            npm run typecheck
  test:
    steps:
      - run: npm run test:unit -- --maxWorkers=1
`;
  assert.deepEqual(ciDeclarationGaps(multilineCi, scripts), ["test:unit"]);
  for (const profile of tsProfiles) {
    assert.deepEqual(ciDeclarationGaps(generatedCi(profile), scripts), [], profile);
  }
});

test("W1-T16292 criterion 4: preflight still refuses unknown targets and missing CI declarations", t => {
  const unknown = gitRepo({ scope: t, seedCommit: false });
  unknown.addRemote("origin", "https://github.com/example/remudero-console.git");
  const unregistered = resolveProjectPreflight(unknown.dir);
  assert.equal(unregistered.kind, "unavailable");
  assert.match(unregistered.reason, /unregistered quality profile: example\/remudero-console/);

  const checkout = gitRepo({ scope: t, seedCommit: false });
  checkout.addRemote("origin", "https://github.com/craigoley/remudero-console.git");
  const quality = targetProfileFor("craigoley", "remudero-console")?.preflight;
  assert.equal(quality?.kind, "consumer");
  const put = (path: string, text: string, mode?: number) => {
    const file = join(checkout.dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { mode });
  };
  put("package.json", JSON.stringify({ scripts: quality.scripts }));
  put("tsconfig.json", "{}");
  for (const tool of quality.tools) put(`node_modules/.bin/${tool}`, "", 0o755);
  for (const name of quality.checks) put(`scripts/${name}.mjs`, "");

  const checks = quality.checks.map(name => `      - run: node scripts/${name}.mjs`).join("\n");
  const workflow = ".github/workflows/ci.yml";
  const ci = generatedCi("ts-web") + `  checks:\n    runs-on: ubuntu-latest\n    steps:\n${checks}\n`;
  put(workflow, ci.replace("        run: npm run test:unit\n", "        run: npm test\n"));
  const missing = resolveProjectPreflight(checkout.dir);
  assert.equal(missing.kind, "unavailable");
  assert.match(missing.reason, /CI declaration missing: npm run test:unit$/);

  put(workflow, ci);
  assert.equal(resolveProjectPreflight(checkout.dir).kind, "consumer");
});

test("W1-T16292 criterion 4: Python and .NET workflows are byte-identical to the baseline", () => {
  // SHA-256 of buildProjectInit's ci.yml, last changed by W1-T18681 (pinned actions, a time limit, and a newer push cancels the older run).
  const baseline = {
    python: "6858a76240bd4395ce9e4a4cd7c24bebdc1f999577b5601ad2b6fdc48f7f68e3",
    dotnet: "381e20a67c7e2f66ea2752d44e7700e5039b6d796ac36a56055ec1a0c6a33aa7",
  } as const;
  for (const profile of ["python", "dotnet"] as const) {
    assert.equal(createHash("sha256").update(generatedCi(profile)).digest("hex"), baseline[profile], profile);
  }
});
