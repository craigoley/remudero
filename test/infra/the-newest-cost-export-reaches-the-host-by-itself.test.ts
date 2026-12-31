import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const JANUARY = "remudero/rmd-daily-actual-cost/20270101-20270131";
const DECEMBER = "remudero/rmd-daily-actual-cost/20261201-20261231";
const fileOf = (id: string) => `rmd-daily-actual-cost_${id}.csv`;

/** A home, a core state directory, and an `az` and a `crontab` that record what they are asked. */
function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}cost-copy-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), home = join(root, "home"), core = join(root, "core"), scratch = join(root, "scratch");
  for (const dir of [bin, home, join(core, "state"), scratch]) mkdirSync(dir, { recursive: true });
  const registry = join(root, "instances.yaml");
  writeFileSync(registry, `instances:\n  site:\n    state_dir: /nowhere\n  core:\n    state_dir: ${core}\n`);
  const calls = join(root, "calls"), blobs = join(root, "blobs"), table = join(root, "crontab");
  writeFileSync(calls, ""); writeFileSync(blobs, ""); writeFileSync(table, "5 1 * * * /somebody/elses-job\n");
  writeFileSync(join(bin, "az"), `#!/bin/bash
printf '%s|%s\\n' "$AZURE_CONFIG_DIR" "$*" >> "$CALLS"
[ "$1" = "$FAIL_AT" ] || [ "$3" = "$FAIL_AT" ] && { echo 'secret detail' >&2; exit 1; }
case "$3" in
  list) cat "$BLOBS" ;;
  download) while [ "$#" -gt 0 ]; do [ "$1" = --file ] && printf '%s' "$CONTENT" > "$2"; shift; done ;;
esac
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, "crontab"), `#!/bin/bash\nif [ "$1" = -l ]; then cat "$TABLE"; else cat > "$TABLE.new" && mv "$TABLE.new" "$TABLE"; fi\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: "", TMPDIR: scratch,
    RMD_INSTANCE_REGISTRY: registry, CALLS: calls, BLOBS: blobs, TABLE: table, CONTENT: "Date\n12/29/2026\n", FAIL_AT: "none" };
  const run = (script: string, args: string[] = [], extra: Record<string, string> = {}) =>
    spawnSync("bash", [join(REPO_ROOT, "deploy", script), ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 20_000 });
  const exports = join(core, "state", "cost-exports");
  return { home, exports, scratch, run, copy: (extra?: Record<string, string>) => run("cost-export-copy.sh", [], extra),
    install: (...args: string[]) => run("install-cost-export-copy.sh", args),
    offer: (...rows: Array<[time: string, name: string]>) => writeFileSync(blobs, rows.map((row) => `${row.join("\t")}\n`).join("")),
    held: () => existsSync(exports) ? readdirSync(exports).sort() : [],
    asked: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean), table: () => readFileSync(table, "utf8") };
}

test("W1-T20066 the newest cost export of the newest month is copied, and an older copy goes", (t) => {
  const h = host(t);
  assert.equal(h.install("--install", "--account", "fleetcosts").status, 0);
  h.offer(["2026-12-31T16:00:00+00:00", `${DECEMBER}/${fileOf("a")}`]);
  assert.equal(h.copy().status, 0);
  assert.deepEqual(h.held(), [fileOf("a")]);
  writeFileSync(join(h.exports, "by-hand.csv"), "kept");
  // In the first days of a month Azure rewrites the month before, here after the new month's own file.
  h.offer(["2027-01-02T16:09:00+00:00", `${DECEMBER}/${fileOf("b")}`], ["2027-01-01T16:00:00+00:00", `${JANUARY}/${fileOf("c")}`],
    ["2027-01-02T16:00:00+00:00", `${JANUARY}/${fileOf("d")}`]);
  const second = h.copy();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(h.held(), ["by-hand.csv", fileOf("d"), `whole-month-20261231_${fileOf("b")}`], "only this job's own older copy is removed");
  assert.equal(readFileSync(join(h.exports, fileOf("d")), "utf8"), "Date\n12/29/2026\n");
  assert.equal(statSync(join(h.exports, fileOf("d"))).mode & 0o077, 0, "the bill is private to its owner");

  const before = h.asked().length;
  assert.match(h.copy().stdout, /is already here/);
  assert.equal(h.asked().slice(before).some((call) => call.includes("blob download")), false, "a file already here is not fetched again");
});

test("W1-T20066 the copy signs in as the machine and leaves no session behind", (t) => {
  const h = host(t);
  h.install("--install", "--account", "fleetcosts");
  h.offer(["2026-12-31T16:00:00+00:00", `${DECEMBER}/${fileOf("a")}`]);
  assert.equal(h.copy().status, 0);
  const calls = h.asked().map((call) => call.split("|"));
  assert.match(calls[0]![1]!, /^login --identity/);
  assert.equal(new Set(calls.map(([config]) => config)).size, 1);
  assert.ok(calls[0]![0]!.startsWith(h.scratch), "its session is not the host owner's");
  assert.ok(calls.slice(1).every(([, args]) => args!.includes("--auth-mode login") && args!.includes("--account-name fleetcosts")));
  assert.deepEqual(readdirSync(h.scratch), []);
});

test("W1-T20066 a copy that fails leaves the last good file and says which step failed", (t) => {
  const h = host(t);
  h.install("--install", "--account", "fleetcosts");
  h.offer(["2026-12-30T16:00:00+00:00", `${DECEMBER}/${fileOf("a")}`]);
  assert.equal(h.copy().status, 0);
  h.offer(["2026-12-31T16:00:00+00:00", `${DECEMBER}/${fileOf("b")}`]);
  const cases: Array<[Record<string, string>, RegExp]> = [[{ FAIL_AT: "login" }, /sign-in failed/], [{ FAIL_AT: "list" }, /could not be listed/],
    [{ FAIL_AT: "download" }, /the download of .* failed/], [{ CONTENT: "" }, /is empty/]];
  for (const [extra, reason] of cases) {
    const failed = h.copy(extra);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, reason);
    assert.ok(!`${failed.stdout}${failed.stderr}`.includes("secret detail"), "Azure's own error text is not repeated");
    assert.deepEqual(h.held(), [fileOf("a")], "no partial file stays");
  }
  h.offer(["2026-12-31T16:00:00+00:00", `${DECEMBER}/bad name;.csv`]);
  assert.match(h.copy().stderr, /unexpected file name/);
  h.offer();
  assert.match(h.copy().stderr, /holds no export file/);
  assert.deepEqual(h.held(), [fileOf("a")]);
});

test("W1-T20066 the installer adds one cron line, keeps the others, and its check reports drift", (t) => {
  const h = host(t);
  assert.equal(h.install("--check").status, 1);
  assert.match(h.install("--install").stderr, /--account/, "the account is asked for once");
  assert.equal(h.install("--install", "--account", "Not/An-Account").status, 2);
  assert.equal(h.install("--install", "--account", "fleetcosts").status, 0);
  assert.equal(h.install("--install").status, 0, "a second install reads the account it kept");
  assert.equal(h.table().split("\n").filter((line) => line.endsWith("# remudero-cost-export-copy")).length, 1);
  assert.match(h.table(), /somebody\/elses-job/);
  assert.equal(statSync(join(h.home, ".config/remudero/cost-export-account")).mode & 0o077, 0);
  assert.equal(h.install("--check").status, 0);
  writeFileSync(join(h.home, ".local/bin/rmd-cost-export-copy"), "# edited\n");
  assert.equal(h.install("--check").status, 1);
});
