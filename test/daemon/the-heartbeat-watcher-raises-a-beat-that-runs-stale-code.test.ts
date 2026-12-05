import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

import { runBeat } from "#test/helpers/fleet-heartbeat-harness.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const workflow = parse(readFileSync(join(REPO_ROOT, ".github/workflows/fleet-heartbeat-watch.yml"), "utf8"));
const branch = "heartbeat-azure";
const livenessSource = `fleet-heartbeat:${branch}`;
const codeSource = `${livenessSource}:code`;
const codeTitle = `fleet-heartbeat (${branch}): the beat runs stale code`;
const staleCode = "STALE — running an older script";

function stepBody(name: string): string {
  const steps: { name?: string; run?: string }[] = workflow.jobs["heartbeat-watch"].steps;
  const matches = steps.filter((step) => step.name?.startsWith(name));
  assert.equal(matches.length, 1, name);
  assert.ok(matches[0].run, `${name} must have a shell body`);
  return matches[0].run;
}

const judge = () => stepBody("Read every host beat branch and judge each age");

function fixture(t: TestContext, payload?: string, { age = 60, expected = branch } = {}) {
  const dir = ownedFixtureDir(t, "heartbeat-code-watch").dir;
  const bin = join(dir, "bin");
  mkdirSync(bin);
  if (payload !== undefined) writeFileSync(join(dir, "beat.txt"), payload);
  writeFileSync(join(bin, "git"), `#!/bin/bash
case "$1" in
  ls-remote) printf 'fake-sha\trefs/heads/%s\n' "$4" ;;
  fetch) exit 0 ;;
  log) case "$3" in --format=%ct) echo "$(( $(date -u +%s) - TEST_BEAT_AGE ))" ;; *) echo 'fixture beat' ;; esac ;;
  show) cat beat.txt ;;
  *) exit 64 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "node"), `#!/bin/bash
set -eu
[ "$1" = scripts/needs-human-issue.mjs ]
shift
operation=raise
source= title= body=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --resolved) operation=resolve; shift ;;
    --source) source="$2"; shift 2 ;;
    --title) title="$2"; shift 2 ;;
    --body-file) body="$2"; test -s "$body"; shift 2 ;;
    *) exit 64 ;;
  esac
done
[ -n "$source" ]
printf '%s\t%s\t%s\t%s\n' "$operation" "$source" "$title" "$body" >> delivery.tsv
`, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HEARTBEAT_BRANCHES: branch,
    DAEMON_EXPECTED_BRANCHES: expected,
    STALE_AFTER_MINUTES: "30",
    TEST_BEAT_AGE: String(age),
  };
  const run = (script: string) => spawnSync("bash", ["-c", script], { cwd: dir, env, encoding: "utf8" });
  const read = (file: string) => existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";
  return { run, read };
}

function beat(codeVerdict?: string): string {
  const lines = ["beat_ts=2026-12-05T13:25:01Z", "daemon_verdict=live", "restart_verdict=unknown"];
  if (codeVerdict !== undefined) {
    lines.push(`beat_code_verdict=${codeVerdict}`, "beat_script_path=/old/scripts/fleet-heartbeat.sh",
      "beat_script_blob=old-blob", "install_script_blob=new-blob", "install_root_head_sha=new-head");
  }
  return lines.join("\n") + "\n";
}

function watch(t: TestContext, payload?: string, options?: { age?: number; expected?: string }) {
  const f = fixture(t, payload, options);
  const judged = f.run(judge());
  const delivered = f.run(stepBody("Deliver or resolve one needs-human issue per host"));
  assert.equal(delivered.status, 0, delivered.stderr);
  const calls = f.read("delivery.tsv").trimEnd().split("\n").map((line) => line.split("\t"));
  const liveness = calls.filter((call) => call[1] === livenessSource);
  assert.equal(liveness.length, 1, "the actual workflow must deliver one liveness verdict");
  return {
    ...judged,
    code: calls.filter((call) => call[1] === codeSource).map(([operation, source, title, body]) => ({ operation, source, title, body })),
    liveness: liveness[0][0],
    state: f.read("heartbeat-state.tsv").trimEnd(),
    report: f.read("heartbeat-report.txt"),
    body: f.read(`heartbeat-code-${branch}.txt`),
  };
}

test("W1-T13163: the watcher raises stale code, including a beat that predates the field", (t) => {
  const stale = watch(t, beat(staleCode));
  assert.equal(stale.status, 1, stale.stderr);
  assert.deepEqual(stale.code, [{ operation: "raise", source: codeSource, title: codeTitle, body: `heartbeat-code-${branch}.txt` }]);
  assert.match(stale.body, /beat_script_path=\/old\/scripts\/fleet-heartbeat\.sh/);
  assert.match(stale.body, /beat_script_blob=old-blob/);
  assert.match(stale.body, /install_script_blob=new-blob/);
  assert.match(stale.body, /install_root_head_sha=new-head/);

  const legacy = watch(t, beat());
  assert.equal(legacy.status, 1, legacy.stderr);
  assert.deepEqual(legacy.code, stale.code);
  assert.match(legacy.body, /fresh beat has no beat_code_verdict field/);

  const current = watch(t, beat("current"));
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(current.code.map(({ operation, source }) => [operation, source]), [["resolve", codeSource]]);
});

test("W1-T13163 criterion 2: one branch's code record and liveness record are independent", (t) => {
  const stale = watch(t, beat(staleCode));
  assert.equal(stale.state, `${branch}\tFRESH`);
  assert.equal(stale.liveness, "resolve");
  assert.equal(stale.code[0]?.operation, "raise");
  for (const verdict of ["current", staleCode, undefined]) {
    const ceased = watch(t, beat(verdict), { age: 4_000 });
    assert.equal(ceased.state, `${branch}\tBEAT_STALE`);
    assert.equal(ceased.liveness, "raise");
    assert.equal(ceased.code[0]?.operation, verdict === "current" ? "resolve" : verdict === staleCode ? "raise" : undefined);
  }
});

test("W1-T13163 criterion 3: unknown, unread and unarmed code readings leave the code record alone", (t) => {
  const published = runBeat().published;
  assert.match(published, /^beat_code_verdict=unknown — /m, "the unmeasurable install fixture must publish an unknown code verdict");
  const unknown = watch(t, beat("unknown — cannot read the install head"));
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.deepEqual(unknown.code, []);
  assert.match(unknown.report, /Heartbeat code: .*unknown — cannot read the install head/);
  const unread = watch(t);
  assert.deepEqual(unread.code, []);
  assert.match(unread.report, /Heartbeat code: not judged — heartbeat.txt could not be read/);
  assert.deepEqual(watch(t, beat("")).code, [], "an empty field is malformed, not absent");
  for (const verdict of [staleCode, "current", undefined]) {
    const unarmed = watch(t, beat(verdict), { expected: "heartbeat-other" });
    assert.equal(unarmed.status, 0, unarmed.stderr);
    assert.deepEqual(unarmed.code, []);
    assert.match(unarmed.report, /not in DAEMON_EXPECTED_BRANCHES/);
  }
});

test("W1-T13163 criterion 4: the workflow self-check rejects a predicate that always or never raises", (t) => {
  const selfCheck = stepBody("Self-check");
  const end = selfCheck.indexOf("# (ii) the beat script parses");
  assert.ok(end > 0);
  // The predicate half needs no runner libraries. The rest separately drives the heartbeat producer.
  const predicates = selfCheck.slice(0, end);
  const predicate = predicates.match(/^is_code_stale\(\) .+$/m)?.[0];
  assert.ok(predicate, "the self-check must define the code predicate");
  assert.ok(judge().split("\n").includes(predicate), "the judging step must use the same predicate");
  const f = fixture(t);
  const committed = f.run(predicates);
  assert.equal(committed.status, 0, committed.stderr);
  assert.match(committed.stdout, /self-check: the code arm raises STALE and fresh field-less beats/);
  for (const [status, expected] of [[1, /a STALE code verdict did not raise/], [0, /a stale beat without a code verdict raised/]] as const) {
    const mutant = f.run(predicates.replace(predicate, `is_code_stale() { return ${status}; }`));
    assert.notEqual(mutant.status, 0);
    assert.match(mutant.stderr, expected);
  }
});
