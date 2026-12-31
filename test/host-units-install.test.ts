import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { decideDeployTrigger } from "../src/lib/deployer.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "./helpers/git-repo.js";

const SCRIPT = "deploy/install-host-units.sh";
const INPUT_ROOT = mkdtempSync(join(tmpdir(), "rmd-hostunits-inputs-"));
const MEMINFO = join(INPUT_ROOT, "meminfo");
const SESSION_UID = "42424";
writeFileSync(MEMINFO, "MemTotal:       16371996 kB\n");
after(() => rmSync(INPUT_ROOT, { recursive: true, force: true }));

/** Run the installer against a throwaway tree so no test can touch real systemd. */
function run(args: string[], env: Record<string, string>, root: string, script = SCRIPT, shell = "bash") {
  return spawnSync(shell, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      RMD_UNIT_DIR: join(root, "systemd"),
      RMD_BIN_DIR: join(root, "bin"),
      RMD_LAUNCHER_PATH: join(root, "rmd-relaunch.sh"),
      RMD_REVIVAL_LOG: join(root, "revivals.log"),
      // W1-T2953: the heap is a REQUIRED input now — it used to default to 4096 while the live
      // host ran 8192, so an install silently halved it. The harness states the host class it is
      // rendering for, exactly as an operator must; a case that wants the refusal overrides this
      // with "" below.
      RMD_NODE_MAX_OLD_SPACE_MB: "8192",
      // The fixture must render the cap on both Linux and Mac, without reading host identity/RAM.
      RMD_SERVICE_UID: SESSION_UID,
      RMD_MEMINFO_PATH: MEMINFO,
      RMD_MEMORY_WEIGHTS: "remudero-daemon=16 remudero-serve=10 remudero-console-daemon=3 remudero-site-daemon=2",
      ...env,
    },
  });
}

function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) return filesUnder(join(dir, entry.name), relative + "/");
    assert.ok(entry.isFile(), `unexpected non-regular artifact: ${relative}`);
    return [relative];
  }).sort();
}

const countFiles = (dir: string) => filesUnder(dir).length;

test("W1-T2877: check mode reports missing units and changes nothing, including deterministic session-slice cap artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-"));
  try {
    const check = run([], {}, root);
    // CHECK IS THE DEFAULT AND IT MUST BE READ-ONLY. An installer whose reporting mode mutates the
    // host cannot be run to find out whether it needs running.
    assert.equal(check.status, 1, "check on an empty tree must exit 1");
    assert.match(check.stdout, /MISSING/, "it must name what is missing");
    assert.equal(countFiles(root), 0, "check mode must create nothing");

    const install = run(["--install"], {}, root);
    assert.equal(install.status, 0, `install failed: ${install.stderr}`);
    const dropinRelative = `systemd/user-${SESSION_UID}.slice.d/50-rmd-cap.conf`;
    assert.deepEqual(filesUnder(root), [
      "bin/acr-login.sh", "bin/rmd-reap-stray-containers", "bin/rmd-resource-policy", "bin/rmd-scratch-mounts", "bin/rmd-session-reaper", "rmd-relaunch.sh",
      "systemd/rmd-acr-login.service", "systemd/rmd-acr-login.timer",
      "systemd/rmd-fleet-exit-watch.service", "systemd/rmd-fleet-watchdog.service", "systemd/rmd-fleet-watchdog.timer", "systemd/rmd-fleet.service",
      "systemd/rmd-reap-stray.service", "systemd/rmd-reap-stray.timer",
      "systemd/rmd-session-reaper.service", "systemd/rmd-session-reaper.timer", dropinRelative,
      "systemd/session-.scope.d/50-rmd-cap.conf", "systemd/user.slice.d/50-rmd-cap.conf",
    ].sort(), "install renders the exact units, helpers, launcher, and session slice drop-ins");
    const dropin = join(root, dropinRelative);
    const cap = readFileSync(dropin, "utf8");
    assert.match(cap, /^\[Slice\]$/m);
    assert.match(cap, /^CPUWeight=30$/m);
    assert.match(cap, /^MemoryHigh=6G$/m);
    assert.doesNotMatch(cap, /MemoryMax/);
    assert.equal(statSync(dropin).mode & 0o777, 0o644);
    const snapshot = () => filesUnder(root).map((path) => {
      const file = join(root, path), stat = statSync(file);
      return { path, text: readFileSync(file, "utf8"), mode: stat.mode, mtime: stat.mtimeMs };
    });
    const installed = snapshot();

    const after = run([], {}, root);
    assert.equal(after.status, 0, "check after install must be clean");
    assert.match(after.stdout, /all units match this repo/);
    assert.deepEqual(snapshot(), installed, "a clean check changes no artifact bytes, modes, or timestamps");

    writeFileSync(dropin, "[Slice]\nCPUWeight=100\nMemoryMax=4G\n");
    const tampered = snapshot();
    const capDrift = run([], {}, root);
    assert.equal(capDrift.status, 1);
    assert.match(capDrift.stdout, /DRIFTED .*50-rmd-cap\.conf/);
    assert.deepEqual(snapshot(), tampered, "check reports cap drift without repairing it");
    rmSync(dropin);
    const missing = snapshot();
    const capMissing = run([], {}, root);
    assert.equal(capMissing.status, 1);
    assert.match(capMissing.stdout, /MISSING .*50-rmd-cap\.conf/);
    assert.deepEqual(snapshot(), missing, "check reports a missing cap without recreating it");

    // DRIFT IS A FINDING, NOT ONLY ABSENCE: a unit edited by hand on the host diverges from what
    // this repo would provision, which is precisely the state W1-T2877 exists to end.
    writeFileSync(join(root, "systemd", "rmd-fleet.service"), "tampered\n");
    const drifted = run([], {}, root);
    assert.equal(drifted.status, 1, "a hand-edited unit must be reported");
    assert.match(drifted.stdout, /DRIFTED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T2877: the rendered launcher refuses on STOP and on an unmounted state root", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-"));
  try {
    assert.equal(run(["--install"], {}, root).status, 0);
    const launcher = readFileSync(join(root, "rmd-relaunch.sh"), "utf8");

    // These four guards were each learned from a real failure; a port that drops any of them is
    // worse than no port, so they are asserted on the RENDERED text rather than trusted.
    assert.match(launcher, /state\/STOP present/, "the STOP refusal must survive rendering");
    assert.match(launcher, /is not mounted/, "the unmounted-state refusal must survive rendering");
    assert.match(launcher, /already running -- nothing to do/, "idempotence must survive rendering");
    assert.match(launcher, /revive boot=/, "the revival record must survive rendering");
    const watchdog = readFileSync(join(root, "systemd", "rmd-fleet-watchdog.service"), "utf8");
    assert.match(watchdog, /^TimeoutStartSec=75min$/m, "a hung oneshot cannot silence every later timer tick");
    assert.match(watchdog, /^KillMode=control-group$/m, "the backstop ends the whole tick, including stuck children");
    assert.match(watchdog, /^SendSIGKILL=yes$/m);


    // The heap ceiling is the difference between the retro rung completing and aborting at ~2046 MB.
    // W1-T2953: the heap comes from the INPUT, never a constant — it rendered 4096 by default while
    // the live host ran 8192, so an install silently halved it. This asserts the harness's declared
    // 8192 reaches the launcher; the required-input refusal is pinned separately below.
    assert.match(launcher, /max-old-space-size=8192/);
    // on-failure:5 is deliberate: exit 0 is a STOP and must not be undone by docker.
    assert.match(launcher, /--restart=on-failure:5/);

    // A second instance must be able to differ: the state root has to come from the input, not a
    // constant baked into the rendered file.
    const other = mkdtempSync(join(tmpdir(), "rmd-hostunits-alt-"));
    try {
      assert.equal(run(["--install"], { RMD_STATE_DIR: "/srv/other-fleet" }, other).status, 0);
      const alt = readFileSync(join(other, "rmd-relaunch.sh"), "utf8");
      assert.match(alt, /STATE_DIR=\/srv\/other-fleet/, "the state root must follow its input");
      assert.doesNotMatch(alt, /rmd-state2/, "no host-specific path may survive an override");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T2877: an unresolvable host value is refused rather than guessed", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-"));
  try {
    // `${VAR-default}` not `${VAR:-default}`: the colon form would substitute this host's path for
    // an EMPTY override, silently provisioning a second machine against a volume it does not have.
    // Guessing a state root is how PAUSE and STOP end up written where nothing reads them.
    const emptyEnvCases: Array<Record<string, string>> = [
      { RMD_STATE_DIR: "" },
      { RMD_IMAGE: "" },
      { RMD_SERVICE_USER: "" },
    ];
    for (const env of emptyEnvCases) {
      const r = run([], env, root);
      assert.equal(r.status, 2, `an empty ${Object.keys(env)[0]} must be refused, not defaulted`);
      assert.match(r.stderr, /FATAL/);
    }
    // A relative state root is refused for the same reason: it resolves against whatever cwd the
    // installer happened to run from.
    assert.equal(run([], { RMD_STATE_DIR: "relative/path" }, root).status, 2);
    // A non-numeric heap ceiling would render an invalid NODE_OPTIONS and the daemon would not boot.
    assert.equal(run([], { RMD_NODE_MAX_OLD_SPACE_MB: "lots" }, root).status, 2);
    assert.equal(countFiles(root), 0, "a refused run must leave nothing behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── W1-T3233: the revival log's reader ───────────────────────────────────────────────────────
//
// `render_launcher` has appended prev_status/prev_exit/prev_restarts since W1-T2877, and nothing
// read it back. MEASURED 2026-09-09: a core.bare flag in the state checkout made entrypoint.sh
// exit 1, and the five-minute watchdog revived the container into the identical death ~90 times
// across 7h32m of total fleet downtime. docker's --restart=on-failure:5 could not bound it,
// because recreating the container RESETS RestartCount — the very fact the record exists to make
// visible.
//
// These cases drive the RENDERED launcher's `--check-crash-loop` mode against fixture logs, so the
// awk that reads the format runs for real — a source-text assertion would pass on an awk that
// matches nothing. The threshold and the revive-anyway guarantee are asserted on the rendered text
// beside them, because those two are what make this a notice rather than a bound that gives up.

/** Install into `root` and return the rendered launcher's path. */
function installedLauncher(root: string): string {
  assert.equal(run(["--install"], {}, root).status, 0);
  return join(root, "rmd-relaunch.sh");
}

/** Run the rendered launcher's read-only crash-loop probe over a fixture log. */
function checkCrashLoop(launcher: string, logLines: readonly string[], root: string): string {
  const logPath = join(root, "fixture-revivals.log");
  writeFileSync(logPath, logLines.join("\n") + (logLines.length > 0 ? "\n" : ""));
  const r = spawnSync("bash", [launcher, "--check-crash-loop", logPath], { encoding: "utf8" });
  assert.equal(r.status, 0, `probe failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** An ISO stamp `secondsAgo` in the past, in the launcher's own second-resolution format. */
function reviveStamp(secondsAgo: number): string {
  return new Date(Date.now() - secondsAgo * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// W1-T3268 — STAMPED FROM THE CLOCK, NOT FROM A CALENDAR DATE. This read a fixed
// `"2026-09-09T02:00:00Z"`, which the recency bound added by W1-T3268 correctly reads as a
// RESOLVED incident: every case below would have reported no crash loop and passed for the wrong
// reason, or failed outright, purely because the calendar moved. A fixture the reader ages against
// the wall clock has to be written from the wall clock.
const revive = (exit: string) => `${reviveStamp(60)} revive boot=0 prev_status=exited prev_exit=${exit} prev_restarts=0`;

test("W1-T3233: a repeated identical exit is reported with its code and count", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-loop-"));
  try {
    const launcher = installedLauncher(root);

    // Five in a row is the shipped threshold — ~25 minutes at the five-minute timer cadence.
    assert.equal(checkCrashLoop(launcher, Array(5).fill(revive("1")), root), "5 1");
    // The count is the TRAILING run, not the total: an earlier, different death does not dilute it.
    assert.equal(checkCrashLoop(launcher, [revive("75"), ...Array(6).fill(revive("1"))], root), "6 1");
    // And the exit code is carried through verbatim, not normalised to a boolean.
    assert.equal(checkCrashLoop(launcher, Array(7).fill(revive("75")), root), "7 75");

    // The threshold and the announce-don't-refuse guarantee survive rendering. The second is the
    // one that matters: a watchdog that gives up on a fleet that would have recovered is strictly
    // worse than ~90 wasted revivals.
    const text = readFileSync(launcher, "utf8");
    assert.match(text, /CRASH_LOOP_RUN=5/, "the threshold must survive rendering");
    assert.match(text, /Reviving anyway; this needs a human/, "the notice must say it did not stop");
    assert.match(text, /never refuses to revive/, "the design constraint must survive rendering");
    // The count is taken AFTER the guards that outrank it, so none of their precedence changes.
    assert.ok(
      text.indexOf("state/STOP present") < text.indexOf("CRASH_LOOP_SIG="),
      "the STOP refusal must still outrank this",
    );
    assert.ok(
      text.indexOf("already running -- nothing to do") < text.indexOf("CRASH_LOOP_SIG="),
      "idempotence must still outrank this",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T3233: a zero exit and a varied history report nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-quiet-"));
  try {
    const launcher = installedLauncher(root);

    // A run of ZEROS is an operator stopping and starting a healthy fleet. --restart=on-failure:5
    // is documented as deliberate precisely so exit 0 is never undone; counting it would fire the
    // notice on the one condition that is definitely fine.
    assert.equal(checkCrashLoop(launcher, Array(20).fill(revive("0")), root), "");

    // A VARIED history is a host having different problems, not one problem repeating.
    assert.equal(checkCrashLoop(launcher, [revive("1"), revive("75"), revive("1"), revive("76")], root), "1 76");

    // An empty log, and a log whose newest entries are zeros after a real loop, both report a
    // trailing run only — the signal is "dying the same way RIGHT NOW", not "ever did".
    assert.equal(checkCrashLoop(launcher, [], root), "");
    assert.equal(checkCrashLoop(launcher, [...Array(9).fill(revive("1")), revive("0")], root), "");

    // `none` is what docker inspect prints for a container that does not exist — a first boot, not
    // a crash. It must not be counted as a repeating exit code.
    assert.equal(checkCrashLoop(launcher, Array(8).fill(revive("none")), root), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── W1-T2953: the renderer must not DOWNGRADE the host it claims to describe ─────────────────
//
// OBSERVED READ-ONLY ON AZURE 2026-09-06: running the tracked installer in check mode reported six
// of seven artifacts DRIFTED. The installed units carried guards the renderer did not — the
// containerd mount on the fleet and watchdog units, Docker ordering and the /mnt/rmd mount on the
// reaper, Persistent=true on its timer, and an 8192MiB heap against a rendered default of 4096. So
// `--install`, which looks like the remedy, would have DELETED all five.
//
// The fixtures below are the REAL units captured off the live host, so "check accepts the host" is
// a claim about the host and not about the renderer agreeing with itself.

// Relative, like SCRIPT above: this suite runs from the repo root.
const AZURE = join("test", "fixtures", "azure-host-units");
const AZURE_LAUNCHER_PATH = "/home/craigoleyagent/rmd-relaunch.sh";

/** The EFFECTIVE DIRECTIVES of a unit — what systemd acts on. Mirrors the installer's own
 *  `effective_directives`, which is why check no longer reports prose as drift. */
function directives(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
}

/** Render every unit against the live host's own inputs, into a throwaway tree. */
function renderAsAzure(root: string, extra: Record<string, string> = {}) {
  return run(["--install"], {
    RMD_NODE_MAX_OLD_SPACE_MB: "8192",
    RMD_SERVICE_USER: "craigoleyagent",
    RMD_STATE_DIR: "/home/craigoleyagent/rmd-state2",
    RMD_REVIVAL_LOG: "/home/craigoleyagent/rmd-revivals.log",
    ...extra,
  }, root);
}

test("W1-T2953: check mode accepts the captured Azure host — every live guard is now rendered", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-azure-"));
  try {
    assert.equal(renderAsAzure(root).status, 0, "render must succeed with the host's own inputs");

    for (const unit of ["rmd-fleet.service", "rmd-fleet-watchdog.service", "rmd-fleet-watchdog.timer", "rmd-reap-stray.timer"]) {
      // The launcher PATH is the one legitimate difference — the fixture names the host's location
      // and the render names this throwaway tree — so it is normalised rather than ignored.
      const rendered = directives(
        readFileSync(join(root, "systemd", unit), "utf8").split(join(root, "rmd-relaunch.sh")).join(AZURE_LAUNCHER_PATH),
      );
      const live = directives(readFileSync(join(AZURE, unit), "utf8"));
      assert.deepEqual(rendered, live, `${unit}: rendered directives must equal the live host's`);
    }

    // The four guards this task exists to stop deleting, asserted by name so a future edit that
    // drops one names itself rather than showing up as an opaque diff.
    const fleet = readFileSync(join(root, "systemd", "rmd-fleet.service"), "utf8");
    const watchdog = readFileSync(join(root, "systemd", "rmd-fleet-watchdog.service"), "utf8");
    const reaperSvc = readFileSync(join(root, "systemd", "rmd-reap-stray.service"), "utf8");
    const reaperTimer = readFileSync(join(root, "systemd", "rmd-reap-stray.timer"), "utf8");
    assert.match(fleet, /RequiresMountsFor=.*\/var\/lib\/containerd/, "containerd mount on the fleet unit");
    assert.match(watchdog, /RequiresMountsFor=.*\/var\/lib\/containerd/, "containerd mount on the watchdog");
    assert.match(reaperSvc, /After=docker\.service/, "Docker ordering on the reaper");
    assert.match(reaperSvc, /RequiresMountsFor=\/mnt\/rmd/, "the reaper's own mount requirement");
    assert.match(reaperTimer, /Persistent=true/, "missed-run recovery on the reaper timer");
    assert.match(readFileSync(join(root, "rmd-relaunch.sh"), "utf8"), /max-old-space-size=8192/, "the host's heap");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T2953: removing any one load-bearing guard makes check report that artifact drifted", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-guard-"));
  try {
    assert.equal(renderAsAzure(root).status, 0);
    // A clean render must check CLEAN first, or every case below passes for the wrong reason.
    assert.equal(renderAsAzure(root).status, 0);
    const clean = run([], { RMD_NODE_MAX_OLD_SPACE_MB: "8192", RMD_SERVICE_USER: "craigoleyagent", RMD_STATE_DIR: "/home/craigoleyagent/rmd-state2", RMD_REVIVAL_LOG: "/home/craigoleyagent/rmd-revivals.log" }, root);
    assert.equal(clean.status, 0, `a freshly rendered tree must check clean; got ${clean.stdout}${clean.stderr}`);

    const guards: [string, RegExp][] = [
      ["systemd/rmd-fleet.service", /^RequiresMountsFor=.*$/m],
      ["systemd/rmd-fleet-watchdog.service", /^RequiresMountsFor=.*$/m],
      ["systemd/rmd-reap-stray.service", /^After=docker\.service$/m],
      ["systemd/rmd-reap-stray.timer", /^Persistent=true$/m],
    ];
    for (const [rel, guard] of guards) {
      const p = join(root, rel);
      const original = readFileSync(p, "utf8");
      assert.match(original, guard, `${rel} must carry the guard before it is removed`);
      writeFileSync(p, original.replace(guard, ""), "utf8");
      const r = run([], { RMD_NODE_MAX_OLD_SPACE_MB: "8192", RMD_SERVICE_USER: "craigoleyagent", RMD_STATE_DIR: "/home/craigoleyagent/rmd-state2", RMD_REVIVAL_LOG: "/home/craigoleyagent/rmd-revivals.log" }, root);
      assert.equal(r.status, 1, `${rel}: a deleted guard must fail check`);
      assert.match(r.stdout, new RegExp(`DRIFTED.*${rel.split("/").pop()!.replace(/\./g, "\\.")}`), `${rel} must be NAMED as the drifted artifact`);
      writeFileSync(p, original, "utf8");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T2953: heap sizing is required and validated, never silently 4096", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-heap-"));
  try {
    // OMISSION IS A NAMED REFUSAL. It used to render 4096 while the live host ran 8192, so an
    // install would have HALVED the daemon's heap without a word — and an undersized heap is what
    // killed the retro rung for six days.
    const missing = run(["--install"], { RMD_NODE_MAX_OLD_SPACE_MB: "" }, root);
    assert.equal(missing.status, 2, "omission must refuse, not default");
    assert.match(missing.stderr, /RMD_NODE_MAX_OLD_SPACE_MB is required and has no default/);
    assert.doesNotMatch(missing.stderr + missing.stdout, /4096/, "the old silent default must not survive even as a suggestion");

    // A non-integer is still refused by name, as before.
    assert.equal(run(["--install"], { RMD_NODE_MAX_OLD_SPACE_MB: "8g" }, root).status, 2);

    // And an explicit value is what reaches the launcher — never a value read back from an already
    // installed one, which would make drift self-ratifying.
    assert.equal(renderAsAzure(root).status, 0);
    assert.match(readFileSync(join(root, "rmd-relaunch.sh"), "utf8"), /max-old-space-size=8192/);
    const other = mkdtempSync(join(tmpdir(), "rmd-hostunits-heap-alt-"));
    try {
      assert.equal(renderAsAzure(other, { RMD_NODE_MAX_OLD_SPACE_MB: "2048" }).status, 0);
      assert.match(readFileSync(join(other, "rmd-relaunch.sh"), "utf8"), /max-old-space-size=2048/);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T2953: the renderer emits no shell error, so its output can be trusted", () => {
  // W1-T3233 shipped a comment containing BACKTICKS inside an unquoted heredoc, so bash EXECUTED it
  // while rendering: a syntax error on stderr and the comment's text replaced by the empty output
  // of a failed command. A renderer that prints errors is not one an operator should --install.
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-clean-"));
  try {
    const r = renderAsAzure(root);
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stderr, /syntax error|command not found/, `renderer stderr: ${r.stderr}`);
    assert.match(readFileSync(join(root, "rmd-relaunch.sh"), "utf8"), /--check-crash-loop <log>/, "the comment must survive rendering intact");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T2953: comment drift alone is NOT drift — the live reaper timer checks clean verbatim", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-prose-"));
  try {
    assert.equal(renderAsAzure(root).status, 0);
    const env = {
      RMD_NODE_MAX_OLD_SPACE_MB: "8192",
      RMD_SERVICE_USER: "craigoleyagent",
      RMD_STATE_DIR: "/home/craigoleyagent/rmd-state2",
      RMD_REVIVAL_LOG: "/home/craigoleyagent/rmd-revivals.log",
    };
    assert.equal(run([], env, root).status, 0, "a freshly rendered tree must check clean first");

    // THE REAL LIVE FILE, VERBATIM. rmd-reap-stray.timer embeds no host paths, so it can be
    // dropped in unmodified: same directives, hand-expanded comments. Under the old byte
    // comparison this read DRIFTED, and that is how four real guard deletions ended up sharing one
    // red check with two paragraphs of prose — a check nobody could act on, while `--install`
    // looked like the remedy and would have deleted the guards.
    const timerPath = join(root, "systemd", "rmd-reap-stray.timer");
    const rendered = readFileSync(timerPath, "utf8");
    const live = readFileSync(join(AZURE, "rmd-reap-stray.timer"), "utf8");
    assert.notEqual(rendered, live, "the fixture must differ from the render, or this proves nothing");
    assert.deepEqual(directives(live), directives(rendered), "...and differ ONLY in comments");

    writeFileSync(timerPath, live, "utf8");
    const r = run([], env, root);
    assert.equal(r.status, 0, `comment-only difference must check clean; got: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /ok      .*rmd-reap-stray\.timer/);

    // ...and a DIRECTIVE change in the same file is still caught, so this is narrowing to comments
    // rather than blinding the check.
    writeFileSync(timerPath, live.replace(/^Persistent=true$/m, "Persistent=false"), "utf8");
    const changed = run([], env, root);
    assert.equal(changed.status, 1, "a changed directive must still fail");
    assert.match(changed.stdout, /DRIFTED.*rmd-reap-stray\.timer/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Operator ruling 2026-10-19: every daemon runs --max-semi-space-size=16 beside its heap ceiling, and
// glibc arena_max 2 with a 128 KiB trim threshold. The launcher renders the node flag into the docker
// run it issues (so a changed flag is units drift the watchdog tick converges); GLIBC_TUNABLES rides
// the build args it sources from deploy/resource-policy.sh at run time.
test("operator ruling 2026-10-19: the rendered launcher starts the daemon under the ruled memory flags", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-memflags-"));
  try {
    assert.equal(renderAsAzure(root).status, 0);
    const launcher = readFileSync(join(root, "rmd-relaunch.sh"), "utf8");
    const nodeOptions = launcher.split("\n").filter((l) => l.includes("NODE_OPTIONS="));
    assert.deepEqual(nodeOptions.map((l) => l.trim()), ['-e "NODE_OPTIONS=--max-old-space-size=8192 --max-semi-space-size=16" \\'], "one NODE_OPTIONS, heap ceiling first");
    assert.match(launcher, /"\$\{RESOURCE_POLICY_BUILD_ARGS\[@\]\}"/, "the build args (which carry GLIBC_TUNABLES) reach the docker run");
    const policy = spawnSync("bash", ["-c", 'source "$1"; resource_policy_build_args remudero-daemon; printf "%s\\n" "${RESOURCE_POLICY_BUILD_ARGS[@]}"', "p", "deploy/resource-policy.sh"], { encoding: "utf8" });
    assert.match(policy.stdout, /^GLIBC_TUNABLES=glibc\.malloc\.arena_max=2:glibc\.malloc\.trim_threshold=131072$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T2953: every guard the LIVE launcher carries is reproduced by the renderer", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-launcher-"));
  try {
    assert.equal(renderAsAzure(root).status, 0);
    const rendered = readFileSync(join(root, "rmd-relaunch.sh"), "utf8");
    const live = readFileSync(join(AZURE, "rmd-relaunch.sh"), "utf8");

    // Captured off the host, so this asserts against what is ACTUALLY running rather than against
    // the renderer's opinion of it. Each guard was learned from a real failure and a port that
    // drops one is worse than no port — which is exactly what `--install` would have done.
    for (const [name, guard] of [
      ["STOP refusal", /state\/STOP present/],
      ["unmounted-state refusal", /is not mounted/],
      ["live-daemon idempotence", /already running -- nothing to do/],
      ["revival record", /revive boot=/],
      ["heap ceiling", /max-old-space-size=8192/],
    ] as [string, RegExp][]) {
      assert.match(live, guard, `the captured live launcher must carry the ${name} (else the fixture is wrong)`);
      assert.match(rendered, guard, `the renderer must reproduce the ${name}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── W1-T3245: the recycle folds into the watchdog's tick, and is NOT a second timer ──────────
//
// MEASURED 2026-09-09: acr-build published a new image at 11:14Z; the running container, created
// by a watchdog revival at 10:15Z, still ran the 09-06 build. The commit it was missing was the
// repair for that morning's 7h32m outage.
//
// NOTHING ON THIS HOST EVER PULLED. `rmd-relaunch.sh` reaches `docker run` with no `docker pull`,
// so a revival recreates from the CACHED image — and that is right: adopting a freshly built,
// untested image mid-crash-loop is the wrong instinct. `recycle-container.sh` does pull and refuses
// on a failed pull, but its only caller is `rmd deploy-run`, which nothing invoked.
//
// FOLDED RATHER THAN SCHEDULED SEPARATELY. Reconciliation is level-triggered: this loop already
// reads observed state and converges, so "is the image current" is the same loop asking a second
// question about the same desired state. A second timer would be a second reconciler over one
// subject.

test("W1-T3245: the watchdog tick evaluates a recycle and no second timer exists", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-fold-"));
  try {
    assert.equal(renderAsAzure(root).status, 0);
    const launcher = readFileSync(join(root, "rmd-relaunch.sh"), "utf8");

    // The tick asks the SUPERVISOR, which owns the idle gate, health check and rollback and reaches
    // recycle-container.sh. It must never shortcut to docker or to a bare restart.
    assert.match(launcher, /bin\/rmd" deploy-run --image-drift-only/);
    assert.doesNotMatch(launcher, /docker pull/, "the launcher itself must never pull — that is the recycle's job");

    // NO SECOND RECONCILER. The whole point of folding is one loop over one subject.
    const entries = readdirSync(join(root, "systemd"), { withFileTypes: true });
    assert.deepEqual(
      entries.map((entry) => entry.name).filter((u) => u.startsWith("rmd-deploy")),
      [],
      "no separate deploy service or timer may be rendered",
    );
    assert.ok(entries.every((entry) => entry.isFile() || entry.isDirectory()), "no symlink or unclassified unit artifact");
    assert.deepEqual(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(),
      [`user-${SESSION_UID}.slice.d`, "session-.scope.d", "user.slice.d"].sort(), "only the session memory and CPU drop-in directories exist");
    assert.deepEqual(entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort(), [
      "rmd-acr-login.service", "rmd-acr-login.timer", "rmd-fleet-exit-watch.service", "rmd-fleet-watchdog.service",
      "rmd-fleet-watchdog.timer", "rmd-fleet.service", "rmd-reap-stray.service", "rmd-reap-stray.timer",
      "rmd-session-reaper.service", "rmd-session-reaper.timer",
    ], "registry refresh adds only its service and timer to the existing units");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T3245: the tick recycles for image drift and never for mount drift", () => {
  // TWO DECISIONS, NOT ONE SCORE. Mount staleness is the daemon's own freshness exit (75), tens of
  // times a day, in seconds; a second actor on that job would race it. `--image-drift-only` is what
  // makes the tick blind to it — asserted on the DECISION, not just on the rendered flag.
  const base = {
    markerPresent: false,
    autoMode: true,
    installHead: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    originMain: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", // the checkout IS behind
    runningHead: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    daemonAlive: true,
    stopPresent: false,
  };

  // Mount drift alone: the operator's full reading deploys; the tick's reading does NOT.
  assert.equal(decideDeployTrigger({ ...base, imageBakedCommitsBehind: 0 }).deploy, true, "control: the full reading acts");
  const tick = decideDeployTrigger({ ...base, imageBakedCommitsBehind: 0, imageDriftOnly: true });
  assert.equal(tick.deploy, false, "the tick must leave mount staleness to the daemon");
  assert.match(tick.reason, /up-to-date/);

  // Image drift: the tick DOES act, even though the checkout is also behind.
  const drifted = decideDeployTrigger({ ...base, imageBakedCommitsBehind: 1, imageDriftOnly: true, imagePublished: true });
  assert.equal(drifted.deploy, true, "a new image is the tick's own business");
  assert.match(drifted.reason, /running image predates 1 baked-path commit/);

  // And STOP still outranks it in the tick's reading too.
  assert.equal(
    decideDeployTrigger({ ...base, imageBakedCommitsBehind: 1, imageDriftOnly: true, autoMode: false, markerPresent: false }).deploy,
    false,
    "no marker and no auto mode is still human-gated",
  );
});

test("W1-T3245: a down daemon is revived from cache, not recycled", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-down-"));
  try {
    assert.equal(renderAsAzure(root).status, 0);
    const launcher = readFileSync(join(root, "rmd-relaunch.sh"), "utf8");

    // The recycle sits INSIDE the already-running branch. A daemon that is DOWN falls through to
    // the ordinary `docker run` from cache — deliberately, because adopting an untested image
    // mid-crash-loop is exactly when you want the known-good one.
    const running = launcher.indexOf("remudero-daemon healthy");
    const dockerRun = launcher.indexOf("docker run -d --name remudero-daemon");
    assert.ok(running > 0 && dockerRun > running, "the revive path must come AFTER the healthy branch");
    assert.match(launcher, /--boot/, "the boot path is unchanged");

    // On --boot the daemon is not running, so the recycle branch is unreachable there by
    // construction; the guard states it rather than relying on that.
    assert.match(launcher, /\[ "\$BOOT" -eq 0 \]/, "the recycle is never considered on a boot run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── W1-T3583: the trusted control checkout advances without waiting on a daemon restart ────────
//
// OBSERVED from the deployed Azure control path on 2026-09-14: `runDeployCycle` fetches, but its
// own fast-forward (`pullFf`) is reached only behind the restart-pressure decision. The unit-
// convergence guard above compares HEAD to whatever `origin/main` already resolves to LOCALLY and
// never fetches, so a clean, below-threshold installer-only change sits fetched-but-unmerged and
// the guard refuses its own out-of-date control tree forever. These cases drive the RENDERED
// launcher end to end against a real, local (no-network) git checkout and origin, so the fetch and
// the `git merge --ff-only` run for real rather than being asserted on source text.

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
      GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    },
  }).trim();
}

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

/**
 * A local (no-network) bare origin plus a seed checkout, pushed twice. Commit "v1" always
 * reports clean and installs nothing; commit "v2" is the "newly merged installer" — it reports
 * DRIFTED and its `--install` writes `markerPath`, so the marker existing at all proves the CHECK
 * ran v2's content and not v1's. Both commits also carry a `bin/rmd` stub that logs every
 * invocation to `deployRunLog`, standing in for the real deploy-supervisor CLI.
 *
 * `cloneAtV1` clones `checkoutDir` before v2 is pushed (checkout starts genuinely BEHIND
 * origin/main, on branch main, clean); otherwise it clones at the v2 tip.
 */
function controlFixture(
  scratchRoot: string,
  checkoutDir: string,
  opts: { cloneAtV1?: boolean } = {},
): { markerPath: string; deployRunLog: string; v1Sha: string; v2Sha: string } {
  mkdirSync(scratchRoot, { recursive: true });
  const markerPath = join(scratchRoot, "install-marker.txt");
  const deployRunLog = join(scratchRoot, "deploy-run.log");
  const origin = gitRepo({ bare: true, kind: "host-units-control-origin" });
  const seed = gitRepo({ kind: "host-units-control-seed" });

  mkdirSync(join(seed.dir, "deploy"), { recursive: true });
  mkdirSync(join(seed.dir, "bin"), { recursive: true });
  writeExecutable(join(seed.dir, "bin", "rmd"), `#!/usr/bin/env bash\necho "$@" >> "${deployRunLog}"\nexit 0\n`);
  writeExecutable(
    join(seed.dir, "deploy", "install-host-units.sh"),
    `#!/usr/bin/env bash\nif [ "\${1:-}" = "--install" ]; then exit 0; fi\nexit 0\n`,
  );
  seed.addRemote("origin", origin.dir);
  seed.git("add", ".");
  seed.git("commit", "--quiet", "-m", "v1");
  seed.git("push", "--quiet", "origin", "main");
  const v1Sha = seed.git("rev-parse", "HEAD");

  if (opts.cloneAtV1) {
    execFileSync("git", ["clone", "--quiet", origin.dir, checkoutDir]);
  }

  writeExecutable(
    join(seed.dir, "deploy", "install-host-units.sh"),
    `#!/usr/bin/env bash\nif [ "\${1:-}" = "--install" ]; then echo v2 > "${markerPath}"; exit 0; fi\nexit 1\n`,
  );
  seed.git("add", ".");
  seed.git("commit", "--quiet", "-m", "v2");
  seed.git("push", "--quiet", "origin", "main");
  const v2Sha = seed.git("rev-parse", "HEAD");

  if (!opts.cloneAtV1) {
    execFileSync("git", ["clone", "--quiet", origin.dir, checkoutDir]);
  }

  return { markerPath, deployRunLog, v1Sha, v2Sha };
}

/** A stub `docker` (always reports the container running, and logs every call) and a stub `sudo`
 *  (drops `-n` and execs directly) so the rendered launcher's healthy, non-boot arm runs for real
 *  without touching the host's actual Docker or elevation. */
function buildStubBin(root: string): { stubDir: string; dockerLog: string } {
  const stubDir = join(root, "stubbin");
  mkdirSync(stubDir, { recursive: true });
  const dockerLog = join(root, "docker.log");
  writeExecutable(
    join(stubDir, "docker"),
    `#!/usr/bin/env bash\necho "$@" >> "${dockerLog}"\nif [ "\${1:-}" = "ps" ]; then echo fake-container-id; fi\nexit 0\n`,
  );
  writeExecutable(join(stubDir, "sudo"), `#!/usr/bin/env bash\nif [ "\${1:-}" = "-n" ]; then shift; fi\nexec "$@"\n`);
  return { stubDir, dockerLog };
}

/** Renders the launcher with `stateDir` baked in as `STATE_DIR`, into its own scratch subdir of
 *  `root` so repeated calls (one per fixture) never collide. */
function renderLauncher(root: string, stateDir: string, label: string): string {
  const renderRoot = join(root, `render-${label}`);
  mkdirSync(renderRoot, { recursive: true });
  const r = run(["--install"], { RMD_STATE_DIR: stateDir }, renderRoot);
  assert.equal(r.status, 0, `render failed: ${r.stderr}`);
  return join(renderRoot, "rmd-relaunch.sh");
}

/** Runs the rendered launcher's healthy, non-boot path (`docker ps` reports a container) against
 *  the stub bin dir built by `buildStubBin`. */
function runLauncherHealthy(launcher: string, stubDir: string): { status: number | null; stdout: string; stderr: string } {
  return spawnSync("bash", [launcher], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
  });
}

/** W1-T3604 split what used to be one fixture directory into two: `converge_host_units` now reads
 *  `${STATE_DIR}/daemon-install` (below, via `controlFixture`), while the healthy tick separately
 *  still asks the DAEMON's own working tree (`${STATE_DIR}/remudero/bin/rmd`) whether a recycle is
 *  due — that read is untouched by this task. This stub gives that second, unrelated read
 *  something to invoke, logging to its own file so the two never share evidence. */
function daemonRmdStub(stateDir: string): string {
  const deployRunLog = join(stateDir, "daemon-tree-deploy-run.log");
  const binDir = join(stateDir, "remudero", "bin");
  mkdirSync(binDir, { recursive: true });
  writeExecutable(join(binDir, "rmd"), `#!/usr/bin/env bash\necho "$@" >> "${deployRunLog}"\nexit 0\n`);
  return deployRunLog;
}

test("W1-T3583: clean control checkout fast-forwards before unit drift check", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-checkout-ff-"));
  try {
    const stateDir = join(root, "state-root");
    mkdirSync(stateDir, { recursive: true });
    const checkoutDir = join(stateDir, "daemon-install");
    const { markerPath, v2Sha } = controlFixture(join(root, "scratch"), checkoutDir, {
      cloneAtV1: true,
    });
    const deployRunLog = daemonRmdStub(stateDir);
    const { stubDir, dockerLog } = buildStubBin(root);
    const launcher = renderLauncher(root, stateDir, "ff");

    const result = runLauncherHealthy(launcher, stubDir);
    assert.equal(result.status, 0, `launcher failed: ${result.stderr}`);

    // THE ADVANCE HAPPENED: a checkout that started behind origin/main is now AT it.
    assert.equal(git(checkoutDir, ["rev-parse", "HEAD"]), v2Sha, "the checkout must fast-forward to origin/main");

    // AND IT HAPPENED BEFORE THE DRIFT CHECK: v1's stub installer always reports clean and never
    // writes the marker, so the marker's very existence proves the check ran v2's — the newly
    // merged — content, not the stale one the checkout started at.
    assert.equal(
      readFileSync(markerPath, "utf8"),
      "v2\n",
      "the newly merged installer must be what converged, proving the advance ran before the check",
    );

    // NO DAEMON RESTART: this is the healthy tick's own unit convergence, not a recreate.
    const dockerCalls = readFileSync(dockerLog, "utf8");
    assert.doesNotMatch(dockerCalls, /^run /m, "the checkout advance must never restart the daemon");
    assert.doesNotMatch(dockerCalls, /^rm /m, "the checkout advance must never recreate the daemon");

    // The same tick's full deploy-supervisor reading still happens.
    assert.match(readFileSync(deployRunLog, "utf8"), /deploy-run --image-drift-only/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T3583: unit checkout advance refuses unfit control state", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-checkout-unfit-"));
  try {
    const { stubDir } = buildStubBin(root);

    // MISSING -- no checkout at all.
    {
      const stateDir = join(root, "missing-state");
      mkdirSync(stateDir, { recursive: true });
      const launcher = renderLauncher(root, stateDir, "missing");
      const result = runLauncherHealthy(launcher, stubDir);
      assert.equal(result.status, 0);
      assert.match(result.stdout + result.stderr, /is not a checkout/);
    }

    // TRACKED-DIRTY -- content is already at v2 (which would otherwise DRIFT and try to install),
    // but an uncommitted tracked change must refuse before that is ever considered.
    {
      const stateDir = join(root, "dirty-state");
      mkdirSync(stateDir, { recursive: true });
      const checkoutDir = join(stateDir, "daemon-install");
      const { markerPath } = controlFixture(join(root, "dirty-scratch"), checkoutDir);
      writeFileSync(join(checkoutDir, "bin", "rmd"), "#!/usr/bin/env bash\nexit 0\n# tampered, uncommitted\n");
      const dirtyBefore = git(checkoutDir, ["status", "--porcelain"]);
      assert.notEqual(dirtyBefore, "", "fixture sanity: the tree must actually be dirty");

      const launcher = renderLauncher(root, stateDir, "dirty");
      const result = runLauncherHealthy(launcher, stubDir);
      assert.equal(result.status, 0);
      assert.match(result.stdout + result.stderr, /checkout is DIRTY/);
      assert.equal(git(checkoutDir, ["status", "--porcelain"]), dirtyBefore, "a dirty tree must never be cleaned");
      assert.ok(!existsSync(markerPath), "never installs from a dirty tree");
    }

    // OFF-MAIN -- a foreign branch, otherwise clean and at origin/main's own content.
    {
      const stateDir = join(root, "offmain-state");
      mkdirSync(stateDir, { recursive: true });
      const checkoutDir = join(stateDir, "daemon-install");
      const { markerPath } = controlFixture(join(root, "offmain-scratch"), checkoutDir);
      git(checkoutDir, ["checkout", "--quiet", "-b", "other-branch"]);

      const launcher = renderLauncher(root, stateDir, "offmain");
      const result = runLauncherHealthy(launcher, stubDir);
      assert.equal(result.status, 0);
      assert.match(result.stdout + result.stderr, /not on branch main/);
      assert.equal(
        git(checkoutDir, ["rev-parse", "--abbrev-ref", "HEAD"]),
        "other-branch",
        "an off-main checkout must never be switched onto main",
      );
      assert.ok(!existsSync(markerPath), "never installs off main");
    }

    // DIVERGED -- a local, unpushed commit while origin ALSO moved on: the ff-only merge must
    // refuse rather than reset or rebase the local work away.
    {
      const stateDir = join(root, "diverged-state");
      mkdirSync(stateDir, { recursive: true });
      const checkoutDir = join(stateDir, "daemon-install");
      const { markerPath } = controlFixture(join(root, "diverged-scratch"), checkoutDir, { cloneAtV1: true });
      writeFileSync(join(checkoutDir, "local-only.txt"), "local\n");
      git(checkoutDir, ["add", "."]);
      git(checkoutDir, ["commit", "--quiet", "-m", "local divergent commit"]);
      const localHead = git(checkoutDir, ["rev-parse", "HEAD"]);

      const launcher = renderLauncher(root, stateDir, "diverged");
      const result = runLauncherHealthy(launcher, stubDir);
      assert.equal(result.status, 0);
      assert.match(result.stdout + result.stderr, /DIVERGED|fast-forward refused/);
      assert.equal(
        git(checkoutDir, ["rev-parse", "HEAD"]),
        localHead,
        "a diverged checkout must never be reset or rebased onto origin/main",
      );
      assert.ok(!existsSync(markerPath), "never installs from a diverged checkout");
    }

    // UNREADABLE -- a corrupted .git must be named and refused, never crash the tick.
    {
      const stateDir = join(root, "unreadable-state");
      mkdirSync(stateDir, { recursive: true });
      const checkoutDir = join(stateDir, "daemon-install");
      const { markerPath } = controlFixture(join(root, "unreadable-scratch"), checkoutDir);
      rmSync(join(checkoutDir, ".git", "HEAD"));

      const launcher = renderLauncher(root, stateDir, "unreadable");
      const result = runLauncherHealthy(launcher, stubDir);
      assert.equal(result.status, 0, "an unreadable checkout must not crash the tick");
      assert.match(result.stdout + result.stderr, /unreadable/);
      assert.ok(!existsSync(markerPath), "never installs from an unreadable checkout");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T3583: advance failure preserves healthy daemon path", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-checkout-preserve-"));
  try {
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    const checkoutDir = join(stateDir, "daemon-install");
    controlFixture(join(root, "scratch"), checkoutDir, { cloneAtV1: true });
    const deployRunLog = daemonRmdStub(stateDir);
    // Diverge it so the advance refuses.
    writeFileSync(join(checkoutDir, "local-only.txt"), "local\n");
    git(checkoutDir, ["add", "."]);
    git(checkoutDir, ["commit", "--quiet", "-m", "local divergent commit"]);

    const { stubDir, dockerLog } = buildStubBin(root);
    const launcher = renderLauncher(root, stateDir, "preserve");

    const result = runLauncherHealthy(launcher, stubDir);
    assert.equal(result.status, 0, `a failed checkout advance must not fail the tick: ${result.stderr}`);
    assert.match(result.stdout + result.stderr, /DIVERGED|fast-forward refused/);

    // THE FULL DEPLOY-SUPERVISOR READING STILL HAPPENS THE SAME TICK.
    assert.match(
      readFileSync(deployRunLog, "utf8"),
      /deploy-run --image-drift-only/,
      "the healthy daemon's deploy-supervisor reading must stay reachable despite the refused advance",
    );

    // AND THE DAEMON ITSELF IS NEVER TOUCHED BY THE FAILED ADVANCE.
    const dockerCalls = readFileSync(dockerLog, "utf8");
    assert.doesNotMatch(dockerCalls, /^run /m, "a failed checkout advance must never restart the daemon");
    assert.doesNotMatch(dockerCalls, /^rm /m, "a failed checkout advance must never recycle the daemon");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── W1-T3604: unit convergence reads the install root, not the daemon's live working tree ─────
//
// MEASURED on the live Azure host 2026-09-15: `converge_host_units` read `${STATE_DIR}/remudero`
// -- the tree the DAEMON ITSELF works in, moved by the freshness sync's `git checkout <sha>` and
// kept dirty by worker exhaust -- and refused 464 of 464 watchdog ticks across 7 days without ever
// once converging. `${STATE_DIR}/daemon-install` is the checkout the deploy supervisor already
// keeps clean and on main (`assessInstallForDeploy`, src/lib/install-root.ts). These two cases
// prove the rendered CHECKOUT now names that tree, and that its own guards still hold.

/** Makes a real, throwaway git repo at `dir` that is BOTH on a detached HEAD and dirty -- the two
 *  conditions journalctl attributed 436 of the 464 refusals to, reproduced directly rather than
 *  via `controlFixture` since this tree must never be read by the guard under test. Built via the
 *  shared `gitRepo()` fixture (never a raw `git init` call site here) and relocated to the exact
 *  `dir` the test needs -- `test/fixture-copy-census.test.ts` tracks raw init sites across
 *  `test/*.test.ts` precisely so a new one migrates through the shared helper instead. */
function unfitDaemonTree(dir: string): void {
  const repo = gitRepo({ seedCommit: false, kind: "unfit-daemon-tree" });
  mkdirSync(dirname(dir), { recursive: true });
  renameSync(repo.dir, dir);
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--quiet", "-m", "seed"]);
  git(dir, ["checkout", "--quiet", "--detach"]);
  writeFileSync(join(dir, "worker-exhaust.txt"), "uncommitted\n"); // dirty, on top of detached
}

test("W1-T3604: unit convergence reads the install root, not the daemon's working tree", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-installroot-converge-"));
  try {
    const stateDir = join(root, "state-root");
    mkdirSync(stateDir, { recursive: true });

    // THE DAEMON'S OWN WORKING TREE -- dirty and detached, exactly as the live host's is by
    // construction. If CHECKOUT still pointed here, every guard below would refuse and no
    // convergence could ever happen: that is the defect this task closes.
    const daemonTree = join(stateDir, "remudero");
    unfitDaemonTree(daemonTree);
    assert.notEqual(git(daemonTree, ["status", "--porcelain"]), "", "fixture sanity: the daemon tree must be dirty");

    // THE INSTALL ROOT -- clean, on main, already at origin/main's v2 tip, whose install reports
    // DRIFTED (v1's `install-host-units.sh` stub always exits 0/no-drift; v2's exits 1 and writes
    // the marker on `--install`).
    const installRootDir = join(stateDir, "daemon-install");
    const { markerPath } = controlFixture(join(root, "scratch"), installRootDir, { cloneAtV1: false });

    const { stubDir } = buildStubBin(root);
    const launcher = renderLauncher(root, stateDir, "converge");
    const result = runLauncherHealthy(launcher, stubDir);
    assert.equal(result.status, 0, `launcher failed: ${result.stderr}`);

    assert.match(result.stdout, /units DRIFTED at/, "the install root must be read as drifted and converged");
    assert.equal(
      readFileSync(markerPath, "utf8"),
      "v2\n",
      "convergence must run against the install root's content, proving CHECKOUT names it",
    );

    // AND THE DAEMON'S OWN TREE WAS NEVER TOUCHED BY THE CONVERGE STEP.
    assert.notEqual(
      git(daemonTree, ["status", "--porcelain"]),
      "",
      "the daemon's own dirty working tree must be left exactly as it was",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T3604: a dirty install root still refuses to converge units", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-installroot-dirty-"));
  try {
    const stateDir = join(root, "state-root");
    mkdirSync(stateDir, { recursive: true });
    const installRootDir = join(stateDir, "daemon-install");
    const { markerPath } = controlFixture(join(root, "scratch"), installRootDir, { cloneAtV1: false });

    // An uncommitted, tracked-file edit on the INSTALL ROOT -- not the daemon's own tree, which
    // does not exist at all in this fixture, proving the refusal below is about the install root.
    writeFileSync(join(installRootDir, "bin", "rmd"), "#!/usr/bin/env bash\nexit 0\n# tampered, uncommitted\n");
    const dirtyBefore = git(installRootDir, ["status", "--porcelain"]);
    assert.notEqual(dirtyBefore, "", "fixture sanity: the install root must actually be dirty");

    const { stubDir } = buildStubBin(root);
    const launcher = renderLauncher(root, stateDir, "installroot-dirty");
    const result = runLauncherHealthy(launcher, stubDir);
    assert.equal(result.status, 0);
    assert.match(result.stdout + result.stderr, /checkout is DIRTY/);
    assert.equal(
      git(installRootDir, ["status", "--porcelain"]),
      dirtyBefore,
      "a dirty install root must never be cleaned",
    );
    assert.ok(!existsSync(markerPath), "never installs from a dirty install root");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T4770: the installer leaves exactly one cleanup crontab entry", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-"));
  try {
    // A fake crontab whose "table" is a file, so no test can touch a real crontab.
    const table = join(root, "crontab.txt");
    const fake = join(root, "fake-crontab");
    writeFileSync(
      fake,
      `#!/usr/bin/env bash\ncase "$1" in\n  -l) [ -f "${table}" ] && cat "${table}" || { echo "no crontab" >&2; exit 1; } ;;\n  -) cat > "${table}" ;;\nesac\n`,
    );
    chmodSync(fake, 0o755);
    const cleanup = join(root, "home", "rmd-host-cleanup.sh");
    const env = { RMD_CLEANUP_PATH: cleanup, RMD_CRONTAB_CMD: fake };
    const entries = () =>
      readFileSync(table, "utf8").split("\n").filter((l) => l.includes(cleanup));

    // CHECK first: read-only, names both artifacts missing
    const before = run([], env, root);
    assert.equal(before.status, 1);
    assert.match(before.stdout, /MISSING .*rmd-host-cleanup\.sh/);
    assert.match(before.stdout, /MISSING crontab entry/);
    assert.equal(existsSync(cleanup), false, "check must not install the script");
    assert.equal(existsSync(table), false, "check must not write the crontab");

    // an unrelated entry and a hand-made, differently scheduled janitor line already exist
    writeFileSync(table, `0 3 * * * /usr/local/bin/backup\n1 * * * * ${cleanup} >> /dev/null\n`);

    const first = run(["--install"], env, root);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(entries().length, 1, "the hand-made line is replaced, not joined");
    assert.equal(
      entries()[0],
      `7 */6 * * * RMD_CLEANUP_WORKTREE_ROOTS=/mnt/scratch/worktrees:/home/craigoleyagent/rmd-work:/mnt/scratch/rmd/hand RMD_CLEANUP_LIVE_CHECKOUTS=/home/craigoleyagent/rmd-mint:/home/craigoleyagent/rmd-op:/mnt/scratch/rmd/hand/wt-reserve ${cleanup} >> ${join(root, "home", "host-cleanup.log")} 2>&1`,
    );
    assert.match(readFileSync(table, "utf8"), /backup/, "unrelated entries survive");

    const second = run(["--install"], env, root);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(entries().length, 1, "a second run must leave exactly one entry");
    assert.equal(readFileSync(cleanup, "utf8"), readFileSync("deploy/rmd-host-cleanup.sh", "utf8"));
    assert.ok((statSync(cleanup).mode & 0o111) !== 0, "the installed script is executable");

    const after = run([], env, root);
    assert.equal(after.status, 0, after.stdout);
    assert.match(after.stdout, /ok      crontab entry/);

    // drift is a finding: an edited script and an edited schedule each read as DRIFTED
    writeFileSync(cleanup, "#!/bin/sh\nexit 0\n");
    assert.match(run([], env, root).stdout, /DRIFTED .*rmd-host-cleanup\.sh/);
    const rescued = run(["--install"], env, root);
    assert.equal(rescued.status, 0, rescued.stderr);
    assert.equal(readFileSync(`${cleanup}.pre-t4770`, "utf8"), "#!/bin/sh\nexit 0\n", "the replaced host copy is kept once");
    writeFileSync(table, readFileSync(table, "utf8").replace("7 */6", "9 */2"));
    assert.match(run([], env, root).stdout, /DRIFTED crontab entry/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the root janitor worktree roots remain configurable in its installed cron entry", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-worktree-roots-"));
  try {
    const table = join(root, "crontab.txt");
    const fake = join(root, "fake-crontab");
    writeFileSync(
      fake,
      `#!/usr/bin/env bash\ncase "$1" in\n  -l) [ -f "${table}" ] && cat "${table}" || { echo "no crontab" >&2; exit 1; } ;;\n  -) cat > "${table}" ;;\nesac\n`,
    );
    chmodSync(fake, 0o755);
    const cleanup = join(root, "home", "rmd-host-cleanup.sh");
    const roots = `${join(root, "scratch-worktrees")}:${join(root, "home", "rmd-work")}`;
    const env = { RMD_CLEANUP_PATH: cleanup, RMD_CRONTAB_CMD: fake, RMD_CLEANUP_WORKTREE_ROOTS: roots };

    const installed = run(["--install"], env, root);
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(
      readFileSync(table, "utf8").trim(),
      `7 */6 * * * RMD_CLEANUP_WORKTREE_ROOTS=${roots} RMD_CLEANUP_LIVE_CHECKOUTS=/home/craigoleyagent/rmd-mint:/home/craigoleyagent/rmd-op:/mnt/scratch/rmd/hand/wt-reserve ${cleanup} >> ${join(root, "home", "host-cleanup.log")} 2>&1`,
    );
    assert.equal(run([], env, root).status, 0, "the exact configured cron entry must pass drift check");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the installer installs the hourly temp sweep and its schedule and keeps the old schedule once", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-"));
  try {
    const table = join(root, "crontab.txt");
    const fake = join(root, "fake-crontab");
    writeFileSync(
      fake,
      `#!/usr/bin/env bash\ncase "$1" in\n  -l) [ -f "${table}" ] && cat "${table}" || { echo "no crontab" >&2; exit 1; } ;;\n  -) cat > "${table}" ;;\nesac\n`,
    );
    chmodSync(fake, 0o755);
    const home = join(root, "home");
    const cleanup = join(home, "rmd-host-cleanup.sh");
    const sweep = join(home, "rmd-tmp-sweep.sh");
    const cronFile = join(root, "cron.d", "rmd-tmp-sweep");
    const env = { RMD_CLEANUP_PATH: cleanup, RMD_CRONTAB_CMD: fake, RMD_TMP_SWEEP_CRON_PATH: cronFile };
    const expectedCron =
      "SHELL=/bin/bash\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n" +
      `0 * * * * root RMD_HOST_CLEANUP_SCRIPT=${cleanup} ${sweep} >> ${join(home, "host-cleanup.log")} 2>&1\n`;

    const before = run([], env, root);
    assert.equal(before.status, 1);
    assert.match(before.stdout, new RegExp(`MISSING ${sweep}`));
    assert.match(before.stdout, new RegExp(`MISSING ${cronFile}`));
    assert.equal(existsSync(sweep), false, "check must not install the sweep");

    // the old shallow mtime + rm -rf schedule is already there
    mkdirSync(join(root, "cron.d"));
    const shallow = "0 * * * * root find /tmp -maxdepth 1 -name 'rmd-*' -mmin +180 -exec rm -rf {} +\n";
    writeFileSync(cronFile, shallow);

    const first = run(["--install"], env, root);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(sweep, "utf8"), readFileSync("deploy/rmd-tmp-sweep.sh", "utf8"));
    assert.ok((statSync(sweep).mode & 0o111) !== 0, "the installed sweep is executable");
    assert.equal(readFileSync(cronFile, "utf8"), expectedCron);
    assert.equal(readFileSync(`${cronFile}.pre-6h-sweep`, "utf8"), shallow, "the replaced schedule is kept");

    const second = run(["--install"], env, root);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(`${cronFile}.pre-6h-sweep`, "utf8"), shallow, "a rerun never overwrites the kept schedule");
    const clean = run([], env, root);
    assert.equal(clean.status, 0, clean.stdout);
    assert.match(clean.stdout, new RegExp(`ok      ${sweep}`));
    assert.match(clean.stdout, new RegExp(`ok      ${cronFile}`));

    writeFileSync(cronFile, shallow);
    assert.match(run([], env, root).stdout, new RegExp(`DRIFTED ${cronFile}`));
    writeFileSync(sweep, "#!/bin/sh\nexit 0\n");
    assert.match(run([], env, root).stdout, new RegExp(`DRIFTED ${sweep}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an install run from a dirty install root is refused and installs nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-installroot-handrun-"));
  try {
    const stateDir = join(root, "state-root");
    mkdirSync(stateDir, { recursive: true });
    const installRoot = join(stateDir, "daemon-install");
    const repo = gitRepo({ kind: "install-root-handrun" });
    renameSync(repo.dir, installRoot);
    cpSync("deploy", join(installRoot, "deploy"), { recursive: true });
    git(installRoot, ["add", "deploy"]);
    git(installRoot, ["commit", "--quiet", "-m", "main's deploy"]);
    const installer = join(installRoot, "deploy", "install-host-units.sh");
    const hostEnv = (state: string, out: string) => ({
      ...process.env,
      RMD_STATE_DIR: state,
      RMD_UNIT_DIR: join(out, "systemd"),
      RMD_BIN_DIR: join(out, "bin"),
      RMD_LAUNCHER_PATH: join(out, "rmd-relaunch.sh"),
      RMD_REVIVAL_LOG: join(out, "revivals.log"),
      RMD_NODE_MAX_OLD_SPACE_MB: "8192",
    });
    const install = (state: string, out: string) =>
      spawnSync("bash", [installer, "--install"], { encoding: "utf8", env: hostEnv(state, out) });

    const clean = install(stateDir, join(root, "clean"));
    assert.equal(clean.status, 0, clean.stderr);
    assert.ok(existsSync(join(root, "clean", "rmd-relaunch.sh")), "a clean install root installs");

    // the shape found on the host: a tracked edit plus a new untracked file, never committed
    writeFileSync(join(installRoot, "deploy", "rmd-host-cleanup.sh"), "#!/bin/sh\n# hand edit\n");
    writeFileSync(join(installRoot, "deploy", "rmd-tmp-sweep.sh"), "#!/bin/sh\n");
    writeFileSync(join(installRoot, "deploy", "rmd-hand-install-only.sh"), "#!/bin/sh\n");
    const dirty = install(stateDir, join(root, "dirty"));
    assert.equal(dirty.status, 2, dirty.stdout);
    assert.match(dirty.stderr, /the install root .*daemon-install has local edits/);
    assert.match(dirty.stderr, / M deploy\/rmd-host-cleanup\.sh/);
    assert.match(dirty.stderr, / M deploy\/rmd-tmp-sweep\.sh/);
    assert.match(dirty.stderr, /\?\? deploy\/rmd-hand-install-only\.sh/);
    assert.equal(existsSync(join(root, "dirty")), false, "a refused install writes nothing");

    // the same tree used as a dev checkout (not this state root's install root) still installs
    const elsewhere = join(root, "other-state");
    mkdirSync(elsewhere);
    const dev = install(elsewhere, join(root, "dev"));
    assert.equal(dev.status, 0, dev.stderr);
    assert.ok(existsSync(join(root, "dev", "rmd-relaunch.sh")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function modeInstallerFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-mode-install-")), output = join(root, "output");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(output);
  const registry = join(root, "instances.yaml"), traps = join(root, "traps"), calls = join(root, "calls");
  mkdirSync(traps);
  writeFileSync(calls, "");
  for (const name of ["docker", "az", "systemctl", "crontab"]) {
    const path = join(traps, name);
    writeFileSync(path, `#!/bin/bash\nprintf '%s\\n' '${name}' >> '${calls}'\nexit 97\n`);
    chmodSync(path, 0o755);
  }
  const row = ["instances:", "  fixture:", "    repo: remudero", `    state_dir: ${root}/state`,
    "    container_name: remudero-fixture", "    service_user: fixture", "    image: example.invalid/remudero:fixture",
    "    max_old_space_mb: 4096", "    service_name: rmd-fixture.service", "    watchdog_service_name: rmd-fixture-watch.service",
    "    watchdog_timer_name: rmd-fixture-watch.timer", `    launcher_path: ${output}/rmd-relaunch.sh`,
    `    revival_log: ${output}/revivals.log`, "    gh_app_id: 1234", "    gh_app_installation_id: 5678",
    "    gh_app_private_key_path: /home/node/.claude/fixture.pem", `    claude_dir: ${root}/claude`,
    `    codex_dir: ${root}/codex`, `    container_config_dir: ${root}/config`];
  const invoke = (extra: string[], script = SCRIPT) => {
    writeFileSync(registry, [...row, ...extra.map(line => `    ${line}`)].join("\n") + "\n");
    return run(["--install", "--instance", "fixture"], { RMD_INSTANCE_REGISTRY: registry,
      RMD_GH_APP_PRIVATE_KEY_HOST_PATH: "",
      RMD_CASH_SECRET_DIR: join(root, "secrets"), RMD_CLEANUP_PATH: "", RMD_LEGACY_USER_UNIT_DIR: "",
      RMD_CRONTAB_CMD: join(traps, "crontab"), PATH: `${traps}:${process.env.PATH ?? ""}` }, output, script, "/bin/bash");
  };
  const snapshot = () => filesUnder(output).map(path => ({ path, bytes: readFileSync(join(output, path), "utf8"), mode: statSync(join(output, path)).mode & 0o777 }));
  return { root, output, calls, invoke, snapshot };
}

test("installer accepts existing shadow and live mode without activating it", t => {
  const f = modeInstallerFixture(t);
  assert.equal(f.invoke([]).status, 0);
  const legacy = f.snapshot();
  for (const mode of ["shadow", "live", '"shadow"', '"live"', "shadow   # comment", "live   "]) {
    const result = f.invoke([`mode: ${mode}`]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.snapshot(), legacy, `mode ${mode} changes no rendered authority or output`);
  }
  const launcher = readFileSync(join(f.output, "rmd-relaunch.sh"), "utf8");
  assert.match(launcher, /RMD_INSTANCE_NAME=fixture/);
  assert.doesNotMatch(launcher, /RMD_INSTANCE_MODE=|RMD_SHADOW_MODE=|RMD_CONTRIBUTOR_ADMISSION=/);
  assert.equal(readFileSync(f.calls, "utf8"), "", "rendering must not execute a host/container transport");
});

test("installer refuses invalid or duplicate mode before effects", t => {
  const control = modeInstallerFixture(t);
  assert.equal(control.invoke(["mode: shadow"]).status, 0);
  const rows = [["mode: LIVE"], ["mode:"], ["mode: unknown"], ['mode: "shadow'], ['mode: live"'],
    ['mode: "live"suffix"'], ["mode: 'shadow'"], ["mode: shadow extra"], ["mode: shadow", "mode: live"],
    ["mode: shadow", "mode: shadow"], ["mode:", "mode: live"]];
  for (const fields of rows) {
    const f = modeInstallerFixture(t), result = f.invoke(fields);
    assert.equal(result.status, 2, `${fields.join(" / ")}: ${result.stderr}`);
    assert.match(result.stderr, /mode/);
    assert.deepEqual(filesUnder(f.output), [], "the first artifact write is forbidden for invalid mode");
    assert.equal(readFileSync(f.calls, "utf8"), "");
  }
});

test("installer mode compatibility preserves legacy output and unknown field refusal", t => {
  const f = modeInstallerFixture(t);
  assert.equal(f.invoke([]).status, 0);
  const legacy = f.snapshot();
  assert.equal(f.invoke(["mode: live"]).status, 0);
  assert.deepEqual(f.snapshot(), legacy);
  assert.equal(f.invoke([]).status, 0);
  assert.deepEqual(f.snapshot(), legacy, "absence introduces no mode default or output field");
  const unknown = modeInstallerFixture(t), result = unknown.invoke(["mode: shadow", "future_mode_policy: enabled"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown field 'future_mode_policy'/);
  assert.deepEqual(filesUnder(unknown.output), []);
});

test("lifecycle mode grammar falsifiers exercise the real script arms: installer", t => {
  const f = modeInstallerFixture(t), deploy = join(f.root, "deploy");
  cpSync("deploy", deploy, { recursive: true });
  const script = join(deploy, "install-host-units.sh"), source = readFileSync(SCRIPT, "utf8");
  assert.equal(f.invoke(["mode: shadow"], script).status, 0, "the unmodified copied default must run first");
  const withoutRecognition = source.replace(/      mode\)\n[\s\S]*?        ;;\n/, "");
  assert.notEqual(withoutRecognition, source);
  writeFileSync(script, withoutRecognition);
  const refused = f.invoke(["mode: shadow"], script);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /unknown field 'mode'/);
  for (const [pattern, fields] of [
    [/^        \[ "\$value" = shadow \].*$/m, ["mode: invalid"]],
    [/^        \[ "\$instance_mode_seen" = 0 \].*$/m, ["mode: shadow", "mode: live"]],
  ] as const) {
    const bad = modeInstallerFixture(t), mutated = source.replace(pattern, "        :");
    assert.notEqual(mutated, source);
    writeFileSync(script, mutated);
    const accepted = bad.invoke([...fields], script);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.ok(filesUnder(bad.output).length > 0, "deleting validation reaches real fixture artifact writes");
  }
  writeFileSync(script, source);
  assert.equal(f.invoke(["mode: live"], script).status, 0);
});

test("the installer renders the hourly root session reaper as a service and timer, and check names its drift", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-session-reaper-"));
  try {
    assert.equal(renderAsAzure(root).status, 0);
    const bin = join(root, "bin", "rmd-session-reaper");
    assert.equal(readFileSync(bin, "utf8"), readFileSync("deploy/rmd-session-reaper.sh", "utf8"), "the reaper is installed verbatim");
    assert.equal(statSync(bin).mode & 0o777, 0o755);
    const service = readFileSync(join(root, "systemd", "rmd-session-reaper.service"), "utf8");
    assert.match(service, new RegExp(`^ExecStart=${join(root, "bin")}/rmd-session-reaper$`, "m"));
    assert.match(service, /^Type=oneshot$/m);
    assert.match(service, /^StateDirectory=rmd-session-reaper$/m);
    assert.match(service, /^StandardOutput=append:\/home\/craigoleyagent\/session-reaper\.log$/m);
    assert.doesNotMatch(service, /^User=/m, "it runs as root: only root sees every process's fds");
    const timer = readFileSync(join(root, "systemd", "rmd-session-reaper.timer"), "utf8");
    assert.match(timer, /^OnUnitActiveSec=1h$/m);
    assert.match(timer, /^WantedBy=timers\.target$/m);

    const env = { RMD_SERVICE_USER: "craigoleyagent", RMD_STATE_DIR: "/home/craigoleyagent/rmd-state2", RMD_REVIVAL_LOG: "/home/craigoleyagent/rmd-revivals.log" };
    assert.equal(run([], env, root).status, 0, "a fresh render checks clean");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    const drifted = run([], env, root);
    assert.equal(drifted.status, 1);
    assert.match(drifted.stdout, /DRIFTED .*bin\/rmd-session-reaper /);
    rmSync(join(root, "systemd", "rmd-session-reaper.timer"));
    assert.match(run([], env, root).stdout, /MISSING .*rmd-session-reaper\.timer/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * W1-T10501: a recording systemctl named through RMD_SYSTEMCTL_CMD. Each call appends its argv as
 * one line; `enable`/`start` remember the unit so `is-enabled`/`is-active` answer like systemd.
 */
function systemctlFixture(root: string) {
  const calls = join(root, "systemctl-calls"), enabled = join(root, "systemctl-enabled"), active = join(root, "systemctl-active");
  const fake = join(root, "fake-systemctl");
  writeFileSync(fake, [
    "#!/usr/bin/env bash",
    `printf '%s\\n' "$*" >> '${calls}'`,
    'unit="${!#}"',
    'case "$1" in',
    `  is-enabled) exec grep -qxF -- "$unit" '${enabled}' ;;`,
    `  is-active) exec grep -qxF -- "$unit" '${active}' ;;`,
    `  enable) printf '%s\\n' "$unit" >> '${enabled}'; case " $* " in *" --now "*) printf '%s\\n' "$unit" >> '${active}' ;; esac ;;`,
    `  start) printf '%s\\n' "$unit" >> '${active}' ;;`,
    "esac",
    "exit 0",
  ].join("\n") + "\n");
  chmodSync(fake, 0o755);
  const env = { RMD_SYSTEMCTL_CMD: fake, RMD_CLEANUP_PATH: "", RMD_LEGACY_USER_UNIT_DIR: "" };
  const lines = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []);
  /** Install, and return this run's stdout and the systemctl lines it recorded. */
  const install = () => {
    const before = lines().length;
    const result = run(["--install"], env, root);
    assert.equal(result.status, 0, result.stderr);
    return { stdout: result.stdout, calls: lines().slice(before) };
  };
  const reloads = (recorded: string[]) => recorded.filter((line) => line === "daemon-reload").length;
  return { install, lines, reloads };
}

/** The first install of a fresh tree must reach the fake, so a dead seam never reads as "zero reloads". */
function freshInstall(root: string) {
  const fx = systemctlFixture(root);
  const first = fx.install();
  assert.ok(first.calls.length > 0, "the fake systemctl recorded no call: RMD_SYSTEMCTL_CMD is not wired");
  assert.equal(fx.reloads(first.calls), 1, "a fresh tree creates every unit and reloads exactly once");
  return { fx, first };
}

test("W1-T10501: a repeat install whose unit files match runs no daemon-reload", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-reload-"));
  try {
    const { fx } = freshInstall(root);
    const repeat = fx.install();
    assert.ok(repeat.calls.length > 0, "the repeat install still asks systemd whether units are enabled");
    assert.equal(fx.reloads(repeat.calls), 0, `no unit changed, so no reload: ${repeat.calls.join(" | ")}`);
    assert.deepEqual(repeat.calls.filter((line) => line.startsWith("enable")), [], "an enabled unit is not re-enabled");
    assert.doesNotMatch(repeat.stdout, /wrote /, "an unchanged file is not rewritten");
    assert.match(repeat.stdout, /ok {6}.*rmd-fleet\.service$/m);
    assert.match(repeat.stdout, /unit files unchanged; no daemon-reload ran/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T10501: a launcher-only drift rewrites the launcher without a daemon-reload", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-reload-"));
  try {
    const { fx } = freshInstall(root);
    const launcher = join(root, "rmd-relaunch.sh"), library = join(root, "bin", "rmd-resource-policy");
    const launcherWant = readFileSync(launcher, "utf8"), libraryWant = readFileSync(library, "utf8");
    // The 10-19, 10-20 and 10-22 host converges: only the launcher or a /usr/local/bin library drifted.
    writeFileSync(launcher, launcherWant.replace("DEPLOY_LOGIC_PATHS", "DEPLOY_LOGIC_PATHS_OLD"));
    writeFileSync(library, libraryWant + "# an older copy\nOLD_POLICY=1\n");
    const converge = fx.install();
    assert.ok(converge.calls.length > 0);
    assert.match(converge.stdout, new RegExp(`wrote {3}${launcher}$`, "m"));
    assert.match(converge.stdout, new RegExp(`wrote {3}${library}$`, "m"));
    assert.equal(readFileSync(launcher, "utf8"), launcherWant, "the drifted launcher is rewritten");
    assert.equal(readFileSync(library, "utf8"), libraryWant, "the drifted library is rewritten");
    assert.equal(fx.reloads(converge.calls), 0, `systemd never reads the launcher: ${converge.calls.join(" | ")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T10501: a changed unit file runs exactly one daemon-reload and enables with --no-reload", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-reload-"));
  try {
    const { fx, first } = freshInstall(root);
    const firstEnables = first.calls.filter((line) => line.startsWith("enable"));
    assert.equal(firstEnables.length, 6, "the core instance enables its service and five timers");
    assert.ok(first.calls.indexOf("daemon-reload") < first.calls.indexOf(firstEnables[0]!), "a new unit is loaded before it is enabled");
    const service = join(root, "systemd", "rmd-fleet.service"), timer = join(root, "systemd", "rmd-fleet-watchdog.timer");
    rmSync(timer);
    const missing = fx.install();
    assert.ok(existsSync(timer), "a MISSING unit is recreated");
    assert.equal(fx.reloads(missing.calls), 1, `a created unit is loaded: ${missing.calls.join(" | ")}`);
    const serviceWant = readFileSync(service, "utf8");
    writeFileSync(service, serviceWant.replace(/^Restart=.*$/m, "Restart=no"));
    assert.notEqual(readFileSync(service, "utf8"), serviceWant, "the fixture really changed a directive");
    writeFileSync(timer, readFileSync(timer, "utf8").replace(/^OnUnitActiveSec=.*$/m, "OnUnitActiveSec=1h"));
    const converge = fx.install();
    assert.equal(fx.reloads(converge.calls), 1, `two changed units, one reload: ${converge.calls.join(" | ")}`);
    assert.equal(readFileSync(service, "utf8"), serviceWant);
    const enables = fx.lines().filter((line) => line.startsWith("enable"));
    assert.ok(enables.length > 0);
    for (const line of enables) assert.match(line, /^enable --no-reload /, `an enable reloads implicitly: ${line}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T10501: guards — comment-only, unreadable, slice drop-in, inactive timer and an unset seam", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-hostunits-reload-"));
  try {
    const { fx } = freshInstall(root);
    const service = join(root, "systemd", "rmd-fleet.service");
    const serviceWant = readFileSync(service, "utf8");
    writeFileSync(service, "# an older comment\n" + serviceWant);
    const comment = fx.install();
    assert.match(comment.stdout, /wrote {3}.*rmd-fleet\.service$/m, "a comment-only difference is still rewritten");
    assert.equal(fx.reloads(comment.calls), 0, "but systemd sees no new directive");

    // An installed entry whose bytes cannot be read (here a dangling link) is never assumed current.
    rmSync(service);
    symlinkSync(join(root, "no-such-unit"), service);
    const unreadable = fx.install();
    assert.equal(fx.reloads(unreadable.calls), 1, "an unreadable installed unit counts as changed");
    assert.equal(readFileSync(service, "utf8"), serviceWant, "and is rewritten as a regular file");

    const dropin = join(root, "systemd", `user-${SESSION_UID}.slice.d`, "50-rmd-cap.conf");
    writeFileSync(dropin, "[Slice]\nMemoryHigh=1G\n");
    const slice = fx.install();
    assert.equal(fx.reloads(slice.calls), 1, "a rewritten slice drop-in reloads once");
    assert.ok(slice.calls.some((line) => line.startsWith(`show user-${SESSION_UID}.slice`)), "the live MemoryHigh confirm still runs");

    writeFileSync(join(root, "systemctl-active"), "");
    const inactive = fx.install();
    assert.deepEqual(inactive.calls.filter((line) => line.startsWith("enable")), [], "enabled timers are not re-enabled");
    assert.ok(inactive.calls.includes("start rmd-fleet-watchdog.timer"), "an enabled but inactive timer is started");

    const traps = join(root, "traps"), trapCalls = join(root, "trap-calls");
    mkdirSync(traps);
    writeFileSync(join(traps, "systemctl"), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${trapCalls}'\nexit 97\n`);
    chmodSync(join(traps, "systemctl"), 0o755);
    rmSync(join(root, "systemd"), { recursive: true });
    const unset = run(["--install"], { RMD_CLEANUP_PATH: "", RMD_LEGACY_USER_UNIT_DIR: "", PATH: `${traps}:${process.env.PATH ?? ""}` }, root);
    assert.equal(unset.status, 0, unset.stderr);
    assert.equal(existsSync(trapCalls), false, "with the seam unset a temp tree never reaches systemctl");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
