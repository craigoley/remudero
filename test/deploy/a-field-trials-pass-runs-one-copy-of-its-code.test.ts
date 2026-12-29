import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// One pass of the host's real script over a real installation checkout. The stand-in for docker maps the container's
// /home/node/Remudero to a scratch folder, runs the copy commands for real, and prints which version each step loads.
function pass(t: TestContext, options: { copyFails?: boolean } = {}) {
  const root = ownedFixtureDir(t, "one-code-copy").dir, bin = join(root, "bin"), core = join(root, "core"), install = join(core, "daemon-install");
  for (const name of ["core", "site", "console"]) {
    mkdirSync(join(root, name, "state"), { recursive: true });
    writeFileSync(join(root, name, "state", "ledger.ndjson"), "");
  }
  mkdirSync(bin);
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "one-code-copy-install" });
  symlinkSync(repo.dir, install);
  for (const dir of ["scripts", "bin", "node_modules"]) mkdirSync(join(install, dir), { recursive: true });
  writeFileSync(join(install, ".gitignore"), "node_modules\n");
  writeFileSync(join(install, "node_modules", "package"), "installed\n");
  const code = ["scripts/private-routing-daily-review.mjs", "scripts/private-field-trials-case-files.mjs", "bin/rmd"];
  const commit = (version: string) => {
    for (const file of code) writeFileSync(join(install, file), `${version}\n`);
    repo.git("add", "-A"); repo.git("commit", "-qm", version);
    return repo.git("rev-parse", "HEAD").trim();
  };
  const first = commit("first");
  writeFileSync(join(root, "instances.yaml"), ["core", "site", "console"].map((name) => `  ${name}:\n    state_dir: ${join(root, name)}\n`).join(""));
  writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(bin, "docker"), `#!/bin/bash
case "$1" in inspect) echo test-image; exit 0 ;; esac
if [[ "$*" == *printenv* ]]; then echo test-credential; exit 0; fi
args=("$@"); args=("\${args[@]//\\/home\\/node\\/Remudero/$TEST_CORE}")
if [[ "$1" == exec ]]; then
  if [[ "$TEST_COPY_FAILS" == 1 ]]; then echo "no space left" >&2; exit 1; fi
  shift; exec "\${args[@]:2}"
fi
for arg in "\${args[@]}"; do
  case "$arg" in
    scripts/*) loaded="$TEST_CORE/daemon-install/$arg" ;;
    */scripts/private-*|*/bin/rmd) loaded="$arg" ;;
  esac
done
sync=follows; [[ "$*" == *"--env RMD_SELF_SYNC_DONE=1 "* ]] && sync=stays
echo "$(basename "$loaded") $(cat "$loaded") $(cat "$(dirname "$loaded")/../node_modules/package") $sync" >> "$TEST_LOADED"
# The daemon moves its installation to a new commit after the first step.
if [[ "$loaded" == *routing* ]]; then
  for file in ${code.join(" ")}; do echo second > "$TEST_CORE/daemon-install/$file"; done
  git -C "$TEST_CORE/daemon-install" -c user.name=t -c user.email=t@example.org commit -qam second
fi
`, { mode: 0o700 });
  const loaded = join(root, "loaded");
  const result = spawnSync("bash", [join(REPO_ROOT, "deploy/field-trials-refresh.sh")], { encoding: "utf8", timeout: 60_000,
    env: { PATH: `${bin}:${process.env.PATH}`, RMD_INSTANCE_REGISTRY: join(root, "instances.yaml"), TEST_CORE: core, TEST_LOADED: loaded,
      TEST_COPY_FAILS: options.copyFails ? "1" : "0" } });
  return { result, first, copy: join(core, "state", "field-trials-code"), install, steps: readFileSync(loaded, "utf8").trim().split("\n") };
}

test("W1-T19873 criterion 1", (t) => {
  const { result, first, copy, install, steps } = pass(t);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(steps, ["private-routing-daily-review.mjs first installed follows",
    "private-field-trials-case-files.mjs first installed follows", "rmd first installed stays"]);
  assert.equal(readFileSync(join(install, "bin", "rmd"), "utf8"), "second\n", "the installation did move during the pass");
  assert.ok(result.stdout.includes(`every step runs the code of ${first}`), result.stdout);
  assert.equal(existsSync(copy), false, "the copy goes when the pass ends");
  assert.equal(readFileSync(join(install, "node_modules", "package"), "utf8"), "installed\n", "and the packages it linked to stay");
});

test("W1-T19873 criterion 2", (t) => {
  const { result, steps } = pass(t, { copyFails: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no copy of the code, so the steps run from the installation: no space left/);
  assert.deepEqual(steps, ["private-routing-daily-review.mjs first installed follows",
    "private-field-trials-case-files.mjs second installed follows", "rmd second installed follows"]);
});
