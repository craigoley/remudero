import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { buildProjectInit, projectInitSteps, type Profile } from "#src/lib/project-init.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const payload = (profile: Profile) => buildProjectInit({
  owner: "acme", repo: "widget", profile,
  baselines: { coveragePct: 80, branchesPct: 80, mutationScorePct: 80, dupPct: 2 },
});
const command = (text: string) => {
  const match = /npm pkg set scripts.typecheck="([^"]+)"/.exec(text);
  assert.ok(match, "setup must name the package script");
  return match[1]!;
};

test("W1-T10264: the setup steps name a type check that skips declaration files", () => {
  for (const profile of ["ts-node", "ts-web"] as const) {
    for (const written of [false, true]) {
      const text = projectInitSteps("acme/widget", payload(profile), written);
      assert.equal(command(text), "tsc -p tsconfig.json --noEmit --declaration false");
      assert.match(text, /composite project, leave out --declaration false/);
      assert.ok(text.indexOf("npm pkg set") < text.indexOf("  3."));
    }
  }
});

test("W1-T10264: the named type check passes and a build still writes declaration files", () => {
  for (const profile of ["ts-node", "ts-web"] as const) {
    const generated = payload(profile);
    const args = command(projectInitSteps("acme/widget", generated, false)).split(" ").slice(1);
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t10264-`));
    try {
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src/index.ts"), "export const value: number = 42;\n");
      writeFileSync(join(dir, "tsconfig.json"), generated.configs["tsconfig.json"]!);
      const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");
      const run = (flags: string[]) => {
        const result = spawnSync(process.execPath, [tsc, ...flags], { cwd: dir, encoding: "utf8" });
        assert.equal(result.status, 0, result.stdout + result.stderr);
      };
      run(args);
      assert.equal(existsSync(join(dir, "dist/index.d.ts")), false);
      run(["-p", "tsconfig.json", "--rootDir", "src"]);
      assert.ok(existsSync(join(dir, "dist/index.d.ts")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("W1-T10264: invariant:generated-files-unchanged", () => {
  for (const profile of ["ts-node", "ts-web"] as const) {
    const generated = payload(profile);
    assert.equal(JSON.parse(generated.configs["tsconfig.json"]!).compilerOptions.declaration, true);
    assert.match(generated.workflows["ci.yml"]!, /run: npm run typecheck\n/);
  }
});

test("W1-T10264: invariant:other-stacks-unchanged", () => {
  for (const profile of ["python", "dotnet"] as const) {
    assert.doesNotMatch(projectInitSteps("acme/widget", payload(profile), false), /tsc|scripts.typecheck|TypeScript/);
  }
});
