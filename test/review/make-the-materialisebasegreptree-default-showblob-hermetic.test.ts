import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { materialiseBaseGrepTree } from "#src/lib/proof-base-stale.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T10686 criterion a: the default showBlob reads blobs from the supplied base tree", async (t) => {
  for (const configSource of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) {
    await t.test(configSource, (t) => {
      const repo = gitRepo({ scope: t, kind: "t10686-base" });
      const scratch = ownedFixtureDir(t, "t10686-config").dir;
      const text = Buffer.from("base bytes\nsecond line\n");
      const binary = Buffer.from([0, 255, 10, 128]);
      writeFileSync(join(repo.dir, "proof.txt"), text);
      writeFileSync(join(repo.dir, "blob.bin"), binary);
      repo.git("add", "proof.txt", "blob.bin");
      repo.git("commit", "-qm", "base blobs");
      const base = repo.git("rev-parse", "HEAD");
      writeFileSync(join(repo.dir, "proof.txt"), "checkout bytes\n");
      const config = join(scratch, "gitconfig");
      writeFileSync(config, "[core]\n\tautocrlf = true\n");
      const overrides = {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "0",
        [configSource]: config,
      };
      const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
      Object.assign(process.env, overrides);
      try {
        const dir = join(scratch, "materialised");
        mkdirSync(dir);
        const result = materialiseBaseGrepTree(repo.dir, base, ["proof.txt", "blob.bin", "missing.txt"], dir);
        assert.deepEqual(result, { unreadable: [], needsCheckout: [] });
        assert.deepEqual(readFileSync(join(dir, "proof.txt")), text);
        assert.deepEqual(readFileSync(join(dir, "blob.bin")), binary);
        assert.throws(() => readFileSync(join(dir, "missing.txt")), { code: "ENOENT" });
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  }
});
