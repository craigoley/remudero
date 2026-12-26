import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, run, SCRIPT, type Fixture } from "./helpers/host-cleanup-fixture.js";

const PROOF = "test/the-janitor-summary-never-reads-an-unknown-disk-as-empty.test.ts";

function readings(fx: Fixture, fields: string[]): void {
  const counter = join(fx.root, "df-count");
  const rows = join(fx.root, "df-rows");
  writeFileSync(counter, "0\n");
  writeFileSync(rows, fields.join("\n") + "\n");
  writeFileSync(fx.env.RMD_CLEANUP_DF, [
    "#!/usr/bin/env bash",
    `count="$(cat '${counter}')"; count=$((count + 1)); echo "$count" > '${counter}'`,
    "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'",
    `sed -n "\${count}p" '${rows}'`,
    "",
  ].join("\n"));
}

function row(pct = "50", avail = "2048"): string {
  return `/dev/fake 1000000 1 ${avail} ${pct}% /`;
}

function summary(stdout: string): string | undefined {
  return stdout.split("\n").find(line => line.startsWith("rmd-host-cleanup: / "));
}

test(`${PROOF}: unreadable root readings are unknown and omit reclaimed space`, () => {
  for (const phase of ["before", "after"]) {
    for (const invalid of ["", row("unreadable"), row("50", "unreadable")]) {
      const fx = fixture();
      const good = row();
      readings(fx, phase === "before"
        ? [invalid, invalid, good, good, good]
        : [good, good, invalid, invalid, good]);
      const r = run(fx);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.equal(r.stderr, "");
      const pct = invalid === row("50", "unreadable") ? "50%" : "unknown";
      assert.equal(summary(r.stdout), phase === "before"
        ? `rmd-host-cleanup: / ${pct} -> 50%`
        : `rmd-host-cleanup: / 50% -> ${pct}`);
      assert.doesNotMatch(summary(r.stdout)!, /reclaimed/);
    }
  }
  const fx = fixture();
  readings(fx, ["", "", "", "", ""]);
  const r = run(fx);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(summary(r.stdout), "rmd-host-cleanup: / unknown -> unknown");
});

test(`${PROOF}: valid readings retain percentages and reclaimed megabytes`, () => {
  const fx = fixture();
  readings(fx, [row("060", "002048"), row("060", "002048"),
    row("050", "004096"), row("050", "004096"), row()]);
  const r = run(fx);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stderr, "");
  assert.equal(summary(r.stdout), "rmd-host-cleanup: / 060% -> 050% (2 MB reclaimed this pass)");
});

test(`${PROOF}: oversized percent and free marks are refused before the pass`, () => {
  const fx = fixture();
  for (const mark of ["18446744073709551701", "123456789012345678901", "0085",
    "85/1234567890123456", "85/1234567890123456G", "85/0000000000000000K"]) {
    const entry = `${fx.rootfs}:${mark}`;
    const r = run(fx, { RMD_CLEANUP_WATCH_FS: entry });
    assert.equal(r.status, 2, `${entry}\n${r.stderr}${r.stdout}`);
    assert.match(r.stderr, /FATAL RMD_CLEANUP_WATCH_FS entry/);
    assert.doesNotMatch(r.stderr, /integer expression|value too great|syntax error/);
    assert.equal(r.stdout, "", "invalid marks must be rejected before cleanup");
  }
});

test(`${PROOF}: three-digit percent and fifteen-digit free marks remain valid`, () => {
  const fx = fixture();
  const r = run(fx, { RMD_CLEANUP_WATCH_FS: `${fx.rootfs}:100/000000000000001K` });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stderr, "");
  assert.match(r.stdout, /mark 100%\/000000000000001K/);
});

// The janitor's own accumulation and report functions, driven directly: a cohort this size would take
// thousands of real removal candidates. A DEBUG trap counts the shell commands they run, which measures
// rescanning without a clock.
const COHORT = `
set -uo pipefail
eval "$(sed -n '/^SUMMARY_KEYS=/,/^# W1-T14401/p' "$1")"
log() { printf '%s\\n' "$*"; }
DRY_RUN=1 DERIVED_REPORT=0 n=$2 kept=$3 commands=0
set -T
trap 'commands=$(( commands + 1 ))' DEBUG
for (( k=0; k<n; k++ )); do tally "sweep /cohort/$(( k % (n / 2) ))" 1048576 "/cohort/entry-$k"; done
tally "sweep /cohort/0" 1048576 /cohort/entry-0
tally $'sweep /odd%0A\\nname' 5 $'/odd\\tpath\\nentry'
DERIVED_REPORT=1; tally "sweep /cohort/0" 7 /cohort/report-only; DERIVED_REPORT=0
summary_keep_path sweep "$kept"
print_tallies
print_class_summary
trap - DEBUG
echo "COMMANDS $commands"
`;

test("deploy janitor aggregates a large dry-run reclaim cohort without rescanning prior rows", () => {
  const fx = fixture();
  const kept = join(fx.scratch, "kept\twith\na tab and newline");
  mkdirSync(kept);
  writeFileSync(join(kept, "data"), "kept");
  const du = spawnSync("du", ["-skx", "--", kept], { encoding: "utf8" });
  const keptBytes = Number(du.stdout.split("\t")[0]) * 1024;

  const commands = [500, 1000].map(n => {
    const r = spawnSync("bash", ["-c", COHORT, "cohort", SCRIPT, String(n), kept], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    const totals = Array.from({ length: n / 2 }, (_, key) => {
      const entries = key === 0 ? 3 : 2;
      return `rmd-host-cleanup: reclaim-total sweep /cohort/${key}: would reclaim ${entries} MB (${entries * 1048576} bytes) in ${entries} entries`;
    });
    const end = r.stdout.indexOf("\nCOMMANDS ");
    assert.equal(r.stdout.slice(0, end), [
      ...totals,
      "rmd-host-cleanup: reclaim-total sweep /odd%0A\nname: would reclaim 0 MB (5 bytes) in 1 entries",
      "rmd-host-cleanup: reclaim-total sweep /cohort/0: would reclaim 0 MB (7 bytes) in 1 entries",
      // entry-0 seen twice counts once here; the report-only tally frees nothing.
      `SUMMARY class=sweep bytes_freed=${n * 1048576 + 5} bytes_kept=${keptBytes} refused=0 kept_bytes_observed=${keptBytes} kept_size_unknown=0 freed_bytes_observed=${n * 1048576 + 5} freed_size_unknown=0 mode=dry-run`,
    ].join("\n"));
    return Number(r.stdout.slice(end).trim().split(" ")[1]);
  });
  // Twice the cohort costs about twice the commands; rescanning prior rows costs about four times.
  assert.ok(commands[1]! < commands[0]! * 2.5, `commands for 500 and 1000 entries: ${commands.join(", ")}`);
});
