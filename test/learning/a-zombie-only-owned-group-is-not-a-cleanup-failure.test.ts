// W1-T15642 — a zombie-only owned group is not a cleanup failure. macOS answers EPERM to a group signal when every
// member has exited but is not yet reaped; Linux answers ESRCH. The retro preflight confirms that answer with a
// `ps` scan that lists the group with every row a zombie before it lets that answer pass.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { groupHoldsOnlyZombies, runRetroPrepublishCommand } from "#src/lib/retro-preflight.js";
import { listProcessGroupMembers } from "#src/lib/worker-containment.js";

const SILENT = "setTimeout(() => process.exit(0), 5000);";
const options = { cwd: REPO_ROOT, encoding: "utf8" as const, maxBuffer: 1024 * 1024, timeout: 150,
  env: { ...process.env, NODE_V8_COVERAGE: "" } };

const eperm = (): NodeJS.ErrnoException => Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });

/** Answers the first group TERM the way macOS does; `emptyFirst` first ends the group, as a zombie-only group is. */
function macosGroupAnswer(t: TestContext, emptyFirst: boolean): { answered: () => number } {
  const real = process.kill.bind(process);
  let answered = 0;
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid < 0 && signal === "SIGTERM" && answered === 0) {
      answered++;
      if (emptyFirst) {
        real(pid, "SIGKILL");
        const deadline = Date.now() + 5_000;
        while (listProcessGroupMembers(-pid).length > 0 && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        assert.deepEqual(listProcessGroupMembers(-pid), [], "fixture: the group has no live member before the EPERM answer");
      }
      throw eperm();
    }
    return real(pid, signal);
  });
  return { answered: () => answered };
}

test("W1-T15642 criterion 1: an EPERM answer for an owned group with no live member is not a cleanup failure", async (t) => {
  const answer = macosGroupAnswer(t, true);
  const result = await runRetroPrepublishCommand(process.execPath, ["-e", SILENT], options);
  assert.equal(answer.answered(), 1, "positive control: the stall stop signalled the owned group");
  assert.equal(result.cleanupError, undefined, String(result.cleanupError));
  assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ETIMEDOUT", "the stall bound stays the result");
});

test("W1-T15642 criterion 2: an EPERM answer while the owned group still has a live member stays a cleanup failure", async (t) => {
  const answer = macosGroupAnswer(t, false);
  const result = await runRetroPrepublishCommand(process.execPath, ["-e", SILENT], options);
  assert.equal(answer.answered(), 1, "positive control: the stall stop signalled the owned group");
  assert.equal((result.cleanupError as NodeJS.ErrnoException | undefined)?.code, "EPERM");
});

test("W1-T15642 criterion 3: only a readable scan listing the group with every row a zombie confirms a zombie-only group", () => {
  const listing = "  101   101 Z\n  102   101 Z+\n  200   200 S\n";
  assert.equal(groupHoldsOnlyZombies(101, () => listing), true, "every row of the group is a zombie");
  assert.equal(groupHoldsOnlyZombies(200, () => listing), false, "a live member");
  assert.equal(groupHoldsOnlyZombies(101, () => `${listing}  103   101 R\n`), false, "one live member among zombies");
  assert.equal(groupHoldsOnlyZombies(300, () => listing), false, "a group the scan no longer lists is unknown, not empty");
  assert.equal(groupHoldsOnlyZombies(101, () => { throw new Error("no ps"); }), false, "an unreadable scan is unknown");
});
