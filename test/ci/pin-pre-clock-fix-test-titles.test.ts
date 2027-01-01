// @source-text-subject: the five test declarations' verbatim titles are the compatibility surface.
// @census-reads: test/cost-governor.test.ts test/daemon-crashloop-wiring.test.ts test/run-task.test.ts test/host-update-reclaim.test.ts test/fleet-heartbeat.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isolatedCheckout } from "#test/helpers/isolated-checkout.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PIN_FILE = "test/ci/pin-pre-clock-fix-test-titles.test.ts";

const PINNED_TEST_TITLES = [
  {
    file: "test/cost-governor.test.ts",
    title: "W1-T317: daemonCommand's WIRED checkCostGovernor reads a REAL ledger, deferred over / clear under the daily ceiling",
  },
  {
    file: "test/daemon-crashloop-wiring.test.ts",
    title: "W1-T215 wiring: a boot into a live storm (6 prior boots in <10m) escalates through the REAL daemonCommand — daemon.crashloop_check breached:true and one daemon.crashloop.escalated marker with the window evidence, delivered:false with no gh",
  },
  {
    file: "test/run-task.test.ts",
    title: "daemonCommand: builds the real daemon deps (sweep + sweepLight wiring) then a present STOP returns exit 0 before any dispatch/sweep/gh (W1-T254)",
  },
  {
    file: "test/host-update-reclaim.test.ts",
    title: "an EXPIRED credential WARNS, naming how long ago — the check that cost four restarts",
  },
  {
    file: "test/fleet-heartbeat.test.ts",
    title: "daemon liveness is the MAX ts over daemon.-prefixed steps — not the last line, not another step",
  },
] as const;

function assertDeclaration(source: string, file: string, title: string): void {
  const declaration = `test(${JSON.stringify(title)},`;
  assert.ok(source.split("\n").some((line) => line.trimStart().startsWith(declaration)),
    `${file} must declare ${declaration} — update PINNED_TEST_TITLES explicitly when renaming it`);
}

test("W1-T20635 criterion 1: every pinned test title appears verbatim in its declared test file", () => {
  for (const { file, title } of PINNED_TEST_TITLES) {
    assertDeclaration(readFileSync(join(REPO_ROOT, file), "utf8"), file, title);
  }
});

// The reads go to a disposable clone that fetches this repository's real origin/main, never to the live checkout.
// Until main holds this file, every pin must match main. After that, a file this change edits is left to criterion 1:
// main still has the old title there, so comparing it would refuse every rename that also edits the pin.
test("W1-T20635 criterion 2: the pinned titles match the origin/main text of each test", () => {
  const fixture = isolatedCheckout(REPO_ROOT);
  try {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", fixture.root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
    git("fetch", "--quiet", "--no-tags", REPO_ROOT, "+refs/remotes/origin/main:refs/remotes/origin/main");
    const mainEntry = (path: string) => git("ls-tree", "refs/remotes/origin/main", "--", path);
    const pinnedOnMain = mainEntry(PIN_FILE) !== "";
    for (const { file, title } of PINNED_TEST_TITLES) {
      if (pinnedOnMain && !mainEntry(file).includes(git("hash-object", "--no-filters", join(REPO_ROOT, file)))) continue;
      assertDeclaration(git("show", `refs/remotes/origin/main:${file}`), `origin/main:${file}`, title);
    }
  } finally {
    fixture.cleanup();
  }
});
