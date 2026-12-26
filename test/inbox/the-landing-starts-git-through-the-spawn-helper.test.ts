/**
 * W1-T19139: every git the feedback landing started was a copy of core's own memory map, about 74 ms on the daemon loop
 * each time. The daemon's spawn helper starts them now. A helper can die with a push under way, and then nobody knows
 * whether the push arrived. These tests kill it before, during and after a push to a real repository; only `gh` is faked.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { ciLearningMergedOriginsAsync, LANDING_BRANCH, landTaskFilesAsync, sweepFeedbackLandingAsync, taskFilesLandingBranchAsync } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { HELPER_SOURCE, installSpawnHelper, startSpawnHelper, type SpawnHelper } from "#src/lib/spawn-helper.js";
import { formatReservationAnchorMessage, taskIdReservationRef } from "#src/lib/task-id-reservation.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Row = { step: string } & Record<string, unknown>;
const FB = "plan/feedback";
const PR_URL = "https://github.com/o/r/pull/1";

function install(t: TestContext, rows: Row[], source?: string): SpawnHelper {
  const helper = startSpawnHelper({ source, log: (step, extra = {}) => { rows.push({ step, ...extra }); } });
  installSpawnHelper(helper);
  t.after(() => { installSpawnHelper(undefined); helper.stop(); });
  return helper;
}

/** A bare origin with one record on main, and a checkout of it holding one new record. */
function fixture(kind: string) {
  const origin = gitRepo({ bare: true, kind: `${kind}-origin` });
  const seed = gitRepo({ kind: `${kind}-seed` });
  seed.addRemote("origin", origin.dir);
  mkdirSync(join(seed.dir, FB), { recursive: true });
  writeFileSync(join(seed.dir, FB, "fb-main.yaml"), "id: fb-main\nstatus: new\nraw: main\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "base");
  seed.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  const root = gitRepo({ cloneFrom: origin.dir, kind: `${kind}-root` }).dir;
  writeFileSync(join(root, FB, "fb-new.yaml"), "id: fb-new\nstatus: new\nraw: new\n");
  const created: string[][] = [];
  const gh = (args: string[]): string => {
    if (args[1] === "list") return created.length > 0 ? JSON.stringify([{ url: PR_URL }]) : "[]";
    if (args[1] === "create") created.push(args);
    return `${PR_URL}\n`;
  };
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}): void => { rows.push({ step, ...extra }); };
  const sweep = () => withLiveWritesAllowed(() =>
    sweepFeedbackLandingAsync(root, { gh, log, planPrPreflight: async () => ({ ok: true, failures: [], unreadable: [] }) }));
  const tip = (): string => origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${LANDING_BRANCH}`).trim();
  const landed = (): string[] => origin.git("ls-tree", "-r", "--name-only", tip()).trim().split("\n");
  return { origin, rows, sweep, tip, landed, created };
}

const LANDED = [`${FB}/fb-main.yaml`, `${FB}/fb-new.yaml`];
/** In the helper's own program: is this the push itself, and not its dry run? */
const REAL_PUSH = `req.args.includes("push") && !req.args.includes("--dry-run")`;
function patched(at: string, added: string): string {
  assert.equal(HELPER_SOURCE.split(at).length, 2, `the helper's program holds ${at} once`);
  return HELPER_SOURCE.replace(at, `${at}\n${added}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1_000 && !holds(); turn++) await sleep(20);
  assert.ok(holds(), what);
}

test("W1-T19139: every git a landing starts goes through the installed helper", async (t) => {
  const f = fixture("landing-routed");
  const routed: Row[] = [];
  install(t, routed);
  const result = await f.sweep();
  assert.equal(result.pushed, true, JSON.stringify(result));
  assert.deepEqual(f.landed(), LANDED);
  const git = routed.filter((row) => row.command === "git");
  assert.equal(git.length, f.rows.find((row) => row.step === "feedback.landing_sweep")?.git_calls, "the landing's own count of its git calls");
  assert.deepEqual(git.filter((row) => row.via !== "helper"), []);
});

test("W1-T19139: a push whose answer is lost with the helper is not repeated, and the next pass lands every record once", async (t) => {
  const cases: Array<[string, string, boolean]> = [
    ["before the push", patched("let child;", `if (${REAL_PUSH}) process.exit(1);`), false],
    ["after the push", patched("const answer = (err, stdout, stderr) => {", `if (${REAL_PUSH}) process.exit(1);`), true],
  ];
  for (const [when, source, arrived] of cases) {
    const f = fixture("landing-lost");
    install(t, [], source);
    const lost = await f.sweep();
    assert.equal(lost.landed, false, `${when}: nothing is claimed as landed`);
    assert.match(lost.error ?? "", /^the answer to the push of .* was lost, so the next pass reads the branch.*helper_died_in_flight/, when);
    assert.equal(f.rows.some((row) => String(row.error).includes("helper_died_in_flight")), true, `${when}: the log says so`);
    assert.equal(f.tip() !== "", arrived, `${when}: whether it arrived is only known from the remote`);
    const before = f.tip();

    const next = await f.sweep();
    assert.equal(next.landed, true, `${when}: ${JSON.stringify(next)}`);
    assert.deepEqual(f.landed(), LANDED, when);
    if (arrived) assert.equal(f.tip(), before, "a push that had arrived is not made again");
    assert.equal(f.created.length, 1, `${when}: one pull request`);
  }
});

test("W1-T19139: a helper that ends while git pushes leaves one landing, whichever push arrives first", async (t) => {
  for (const nextPassFirst of [false, true]) {
    const f = fixture("landing-during");
    const gate = makeTempDir("landing-gate");
    const [started, go] = [join(gate, "started"), join(gate, "go")];
    const hook = join(f.origin.dir, "hooks", "pre-receive");
    mkdirSync(dirname(hook), { recursive: true });
    // Only the first push waits.
    writeFileSync(hook, `#!/bin/sh\n[ -e "${started}" ] && exit 0\n: > "${started}"\ni=0\nwhile [ ! -e "${go}" ] && [ "$i" -lt 3000 ]; do sleep 0.02; i=$((i + 1)); done\n`);
    chmodSync(hook, 0o755);
    const helper = install(t, []);
    const sweeping = f.sweep();
    await until("the push reached the remote", () => existsSync(started));
    process.kill(helper.pid!, "SIGKILL");
    const lost = await sweeping;
    assert.equal(lost.landed, false);
    assert.match(lost.error ?? "", /the answer to the push of .* was lost/);
    assert.equal(f.tip(), "", "the push is still under way");

    if (!nextPassFirst) {
      writeFileSync(go, "");
      await until("the orphaned push arrives", () => f.tip() !== "");
    }
    const before = f.tip();
    const next = await f.sweep();
    assert.equal(next.landed, true, JSON.stringify(next));
    const tip = f.tip();
    if (nextPassFirst) {
      writeFileSync(go, "");
      await sleep(500);
    } else assert.equal(tip, before, "the push that arrived is not made again");
    assert.equal(f.tip(), tip, "the slower push replaces nothing");
    assert.deepEqual(f.landed(), LANDED);
    assert.equal(f.created.length, 1, "one pull request");
  }
});

test("W1-T19139: a read whose answer is lost with the helper is asked again", async (t) => {
  const f = fixture("landing-read");
  const rows: Row[] = [];
  install(t, rows, patched("let child;", `if (req.args.includes("rev-parse")) process.exit(1);`));
  const result = await f.sweep();
  assert.equal(result.pushed, true, JSON.stringify(result));
  assert.deepEqual(f.landed(), LANDED);
  assert.ok(rows.some((row) => row.via === "direct" && /helper_exited/.test(String(row.reason))), "directly, since the helper is gone");
});

test("W1-T19139: git gets the same environment and arguments from the helper as from a direct start, and no log row holds a secret", async (t) => {
  const f = fixture("landing-env");
  const bin = makeTempDir("landing-bin");
  const seen = join(bin, "seen");
  // `env -0` keeps a value with a line break whole. The shell's own three variables are left out.
  writeFileSync(join(bin, "git"), `#!/bin/sh\n{ printf '%s\\0' "$@"; pwd; env -0 | grep -zvE '^(_|SHLVL|PWD)=' | sort -z; } > "${seen}"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const secret = "sentinel-value\nof two lines";
  const prior = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN };
  process.env.PATH = `${bin}${delimiter}${prior.PATH ?? ""}`;
  process.env.GH_TOKEN = secret;
  t.after(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

  await ciLearningMergedOriginsAsync(f.origin.dir);
  const direct = readFileSync(seen, "utf8");
  writeFileSync(seen, "");
  const rows: Row[] = [];
  install(t, rows);
  await ciLearningMergedOriginsAsync(f.origin.dir);
  assert.ok(direct.includes(secret), "the control: git sees the login's variable");
  assert.equal(readFileSync(seen, "utf8"), direct);
  assert.deepEqual(rows.map((row) => [row.step, row.via, row.command]), [["spawn.routed", "helper", "git"]]);
  assert.equal(JSON.stringify(rows).includes("sentinel-value"), false);
});

test("W1-T19139: a task file that a landing refuses gives its id back through a direct git, never through the helper", async (t) => {
  const f = fixture("landing-release");
  const root = gitRepo({ cloneFrom: f.origin.dir, kind: "landing-release-files" });
  const stateRoot = makeTempDir("landing-release-state");
  const target = { owner: "o", repo: "r" };
  const id = "W1-T90003";
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}): void => { rows.push({ ...extra, step }); };
  const branch = await taskFilesLandingBranchAsync(target);
  const tree = root.git("hash-object", "-w", "-t", "tree", "/dev/null").trim();
  const anchor = root.git("commit-tree", tree, "-m", formatReservationAnchorMessage({ branch, startedAt: "2026-12-26T00:00:00Z" })).trim();
  root.git("push", "--quiet", "origin", `${anchor}:${taskIdReservationRef(id)}`);
  const reserved = (): string => f.origin.git("for-each-ref", "--format=%(objectname)", taskIdReservationRef(id)).trim();
  assert.equal(reserved(), anchor);

  // Every git that starts writes its parent and its arguments.
  const bin = makeTempDir("landing-release-bin");
  const seen = join(bin, "seen");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$PPID $*" >> "${seen}"\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const helper = install(t, []);
  const prior = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prior ?? ""}`;
  t.after(() => { process.env.PATH = prior; });
  const relPath = `plan/tasks.d/${id}-fixture.yaml`;
  const content = `- id: ${id}\n  repo: r\n  status: queued\n  attempts: 0\n  origin: "fixture:${id}"\n`;
  const result = await withLiveWritesAllowed(() => landTaskFilesAsync(root.dir,
    [{ relPath, content, newFile: true, claim: `the task ${id} is filed`, proof: `grep: id: ${id} in ${relPath}` }], {
      stateRoot, targetRepository: target, log, gh: () => "[]",
      planPrPreflight: async () => ({ ok: false, failures: [{ check: "proof-discrimination", firstLine: "fixture refusal" }], unreadable: [] }),
    }));

  assert.deepEqual(result.refused.map((row) => [row.path, row.id_release]), [[relPath, "released"]], JSON.stringify({ result, rows }));
  assert.equal(reserved(), "", "the id is free again");
  const starts = readFileSync(seen, "utf8").trim().split("\n");
  const release = starts.findIndex((line) => line.includes(taskIdReservationRef(id)));
  const through = (lines: string[]): string[] => lines.filter((line) => line.startsWith(`${helper.pid} `));
  assert.ok(through(starts.slice(0, release)).length > 0, "the control: the landing's own git went through the helper");
  assert.ok(starts.slice(release).some((line) => / grep /.test(line)), "the control: the release looked for the id in task files");
  assert.deepEqual(through(starts.slice(release)), [], "from the first look at the reservation on");
});
