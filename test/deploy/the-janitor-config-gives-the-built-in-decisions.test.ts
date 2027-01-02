import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { age, fixture } from "#test/helpers/host-cleanup-fixture.js";
import { preserveRetireFixtureArgs } from "#test/helpers/preserve-retire-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const mac = join(REPO_ROOT, "deploy/mac");
const builtInAccount = "craigoley";
const builtInOwner = "github.com/craigoley";
const alternateOwner = "git.example.test/other-owner";

function setup(t: TestContext, account = builtInAccount) {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const home = realpathSync(fx.home);
  chmodSync(home, 0o700);
  const scratch = realpathSync(fx.scratch);
  const bin = join(fx.root, "bin");
  const stat = execFileSync("sh", ["-c", "command -v stat"], { encoding: "utf8" }).trim();
  const id = execFileSync("sh", ["-c", "command -v id"], { encoding: "utf8" }).trim();
  const find = execFileSync("sh", ["-c", "command -v find"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "id"), `#!/bin/bash
if [ "$*" = -un ]; then printf '%s\n' "$FIXTURE_ACCOUNT"; else exec "$FIXTURE_ID" "$@"; fi
`, { mode: 0o755 });
  // Only the fixture's account name and timestamps are simulated. File mode and UID checks are real.
  writeFileSync(join(bin, "stat"), `#!/bin/bash
case "$2" in
  %U|%Su) printf '%s\n' "$FIXTURE_ACCOUNT"; exit 0 ;;
  '%m %c') shift 2; exec "$FIXTURE_STAT" -f '%m %m' "$@" ;;
  '%Y %Z') shift 2; exec "$FIXTURE_STAT" -c '%Y %Y' "$@" ;;
esac
exec "$FIXTURE_STAT" "$@"
`, { mode: 0o755 });
  writeFileSync(join(bin, "find"), `#!/bin/bash
args=()
while [ "$#" -gt 0 ]; do
  if [ "$1" = -user ] && [ "$2" = "$FIXTURE_ACCOUNT" ]; then
    args+=(-user "$("$FIXTURE_ID" -u)"); shift 2
  else
    args+=("$1"); shift
  fi
done
exec "$FIXTURE_FIND" "\${args[@]}"
`, { mode: 0o755 });
  writeFileSync(join(bin, "ps"), '#!/bin/bash\nprintf "1 /bin/sh\n"\n', { mode: 0o755 });
  writeFileSync(join(bin, "lsof"), '#!/bin/bash\n[ "$*" = "-nP -Fn" ]\n', { mode: 0o755 });
  const seed = gitRepo({ scope: t, kind: "janitor-config-git" });
  seed.git("clone", "--quiet", seed.dir, scratch);
  writeFileSync(join(scratch, ".git/info/exclude"), "/idle/\n");
  for (const [name, payload] of [["idle", "report.txt"], ["held", ".rmd-janitor-keep"]] as const) {
    const path = join(scratch, name);
    mkdirSync(path);
    writeFileSync(join(path, payload), "fixture\n");
    age(path, 8);
  }
  const config = join(home, ".config/remudero/janitor.conf");
  const preserveConfig = join(home, ".local/state/remudero/preserve-retire.json");
  mkdirSync(dirname(preserveConfig), { recursive: true, mode: 0o700 });
  writeFileSync(preserveConfig, JSON.stringify({ enabled: true, roots: [], census_seconds: 5 }), { mode: 0o600 });
  const managed = join(home, "incoming", "managed");
  const unrelated = join(home, "incoming", "unrelated");
  mkdirSync(dirname(managed), { mode: 0o700 });
  const checkout = join(scratch, "rmd-owner-clone");
  for (const [path, origin] of [[managed, builtInOwner], [unrelated, alternateOwner], [checkout, builtInOwner]] as const) {
    seed.git("clone", "--quiet", seed.dir, path);
    seed.git("-C", path, "remote", "set-url", "origin", `https://${origin}/remudero.git`);
  }
  seed.git("-C", checkout, "branch", "keep-local-branch");
  age(checkout, 8);
  const installed = join(fx.root, "installed");
  mkdirSync(installed);
  symlinkSync(join(mac, "tmp-reclaim.sh"), join(installed, "tmp-reclaim.sh"));
  for (const file of ["deploy/mac/install-janitor.sh", "deploy/mac/tmp-reclaim.sh", "deploy/mac/cache-reclaim.py",
    "deploy/mac/preserve-retire.py", "deploy/mac/remudero-janitor.sh", "deploy/workspace-retirement-guard.sh",
    "deploy/dependency-seed-guard.sh"]) {
    const path = join(seed.dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture refresh blob\n");
  }
  seed.git("add", "deploy");
  seed.git("commit", "-qm", "refresh source set");
  seed.git("update-ref", "refs/remotes/origin/main", "HEAD");

  const env = {
    ...process.env, HOME: home, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    FIXTURE_ACCOUNT: account, FIXTURE_STAT: stat, FIXTURE_ID: id, FIXTURE_FIND: find,
    REMUDERO_JANITOR_ACCOUNT_HOME: home, REMUDERO_JANITOR_SCAN_ROOTS: scratch, REMUDERO_JANITOR_DIRECTORY_ROOTS: "",
    REMUDERO_JANITOR_LOG: join(fx.root, "janitor.log"), REMUDERO_JANITOR_DECISION_LOG: join(fx.root, "decisions.tsv"),
    REMUDERO_JANITOR_LOCK_DIR: join(fx.root, "janitor.lock"),
  };
  function run(command: string, args: string[]) {
    const result = spawnSync(command, args, { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
    return result.stdout;
  }
  return {
    home, scratch, checkout, managed, unrelated,
    configure(operator: string, owner: string) {
      mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
      writeFileSync(config, `[janitor]\noperatorAccount = ${operator}\nownerRemote = ${owner}\n`, { mode: 0o600 });
    },
    janitor() { return run("bash", [join(mac, "remudero-janitor.sh"), "--dry-run"]); },
    preserve() {
      return run("python3", preserveRetireFixtureArgs(home, join(mac, "preserve-retire.py"), [
        "--home", home, "--now", String(Math.floor(Date.now() / 1000) + 48 * 3600), "--temp-base", scratch,
      ]));
    },
    refresh(owner: string) {
      const origin = `https://${owner}/remudero.git`;
      seed.git("config", "remote.origin.url", origin);
      writeFileSync(join(installed, "install-source"), `checkout=${seed.dir}\nlayout=home-bin\norigin=${origin}\n`);
      return run("bash", [join(installed, "tmp-reclaim.sh"), "--refresh-install", "--dry-run"]);
    },
  };
}

function decisions(output: string) {
  return output.split("\n").filter(line => /WOULD-REMOVE-SCRATCH |repository, state, keys or coordination|extra-local-branches|non-remudero-origin|WOULD-RETIRE|janitor refresh: would install/.test(line))
    .map(line => line.replace(/^\S+T\S+ /, ""));
}

test("W1-T13762 criterion 1: the configured built-in account and owner give the same keep and retire decisions", (t) => {
  const fx = setup(t);
  const fallback = [decisions(fx.janitor()), decisions(fx.preserve()), decisions(fx.refresh(builtInOwner))];
  fx.configure(builtInAccount, builtInOwner);
  const janitor = fx.janitor();
  assert.match(janitor, /janitor config: loaded /);
  assert.match(janitor, /WOULD-REMOVE-SCRATCH .*\/idle/);
  assert.match(janitor, /SKIP scratch .*\/held/);
  assert.match(janitor, /SKIP extra-local-branches .*\/rmd-owner-clone/);
  const preserve = fx.preserve();
  assert.ok(preserve.includes(`WOULD-RETIRE clone ${fx.managed}`), preserve);
  assert.ok(!preserve.includes(fx.unrelated), preserve);
  const refresh = fx.refresh(builtInOwner);
  assert.match(refresh, /janitor refresh: would install /);
  assert.deepEqual(fallback, [decisions(janitor), decisions(preserve), decisions(refresh)]);
});

test("W1-T13762 criterion 2: a missing config is logged and the built-in decisions still apply", (t) => {
  const fx = setup(t);
  const janitor = fx.janitor();
  assert.match(janitor, /janitor config: missing .*janitor\.conf; using built-in values/);
  assert.match(janitor, /WOULD-REMOVE-SCRATCH .*\/idle/);
  assert.match(janitor, /SKIP scratch .*\/held/);
  assert.match(janitor, /SKIP extra-local-branches .*\/rmd-owner-clone/);
  assert.match(fx.preserve(), /janitor config: missing; using built-in values/);
  const refresh = fx.refresh(builtInOwner);
  assert.match(refresh, /janitor config: missing .*janitor\.conf; using built-in values/);
  assert.match(refresh, /janitor refresh: would install /);
});

test("a different account and owner change the janitor, preserve and refresh decisions", (t) => {
  const fx = setup(t, "other-operator");
  assert.doesNotMatch(fx.janitor(), /WOULD-REMOVE-SCRATCH .*\/idle/);
  assert.match(fx.refresh(alternateOwner), /kept \(origin is not the remudero repository/);
  fx.configure("other-operator", alternateOwner);
  const janitor = fx.janitor();
  assert.match(janitor, /WOULD-REMOVE-SCRATCH .*\/idle/);
  assert.match(janitor, /SKIP non-remudero-origin .*\/rmd-owner-clone/);
  const preserve = fx.preserve();
  assert.ok(preserve.includes(`WOULD-RETIRE clone ${fx.unrelated}`), preserve);
  assert.ok(!preserve.includes(fx.managed), preserve);
  assert.match(fx.refresh(alternateOwner), /janitor refresh: would install /);
});
