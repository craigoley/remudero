import assert from "node:assert/strict";
import { test } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import {
  dispatchClaimRef, gitDispatchClaimReserver, gitDispatchClaimReserverAsync,
  holdDispatchClaim, type GitAnswer,
} from "#src/lib/dispatch-claim.js";

test("W1-T19557: dispatch.claim_renew_failed no longer recurs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const asyncMode of [false, true]) {
    const origin = gitRepo({ bare: true, scope: t });
    const work = gitRepo({ scope: t });
    work.addRemote("origin", origin.dir);
    let loseResponse = false;
    const run = (args: string[]): GitAnswer => {
      const stdout = work.git(...args);
      if (args[0] === "push" && loseResponse) {
        return { status: 1, stdout: "", stderr: "connection reset after push" };
      }
      return { status: 0, stdout, stderr: "" };
    };
    const reserver = asyncMode ? gitDispatchClaimReserverAsync({ run: async (args) => run(args) }) : gitDispatchClaimReserver({ run });
    const anchor = await reserver.mintAnchor();
    assert.equal(await reserver.attempt("T-RENEW", anchor), "created");
    loseResponse = true;
    const rows: unknown[] = [];
    const lease = holdDispatchClaim("T-RENEW", reserver, anchor, { intervalMs: 10, log: (step, fields) => rows.push({ step, ...fields }) });
    t.mock.timers.tick(10);
    const held = await lease.stop();
    assert.notEqual(held, anchor);
    assert.equal(origin.git("rev-parse", dispatchClaimRef("T-RENEW")), held);
    // A subsequent renewal must use the accepted sha rather than falsely report a lost claim.
    assert.equal((await reserver.renew!("T-RENEW", held)).outcome, "renewed");
    assert.deepEqual(rows, []);
  }
});

test("W1-T19557: the symptom is still recorded when its failure occurs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const asyncMode of [false, true]) {
    for (const verification of ["unchanged", "unreachable", "other-holder"]) {
      const origin = gitRepo({ bare: true, scope: t });
      const work = gitRepo({ scope: t });
      work.addRemote("origin", origin.dir);
      let fail = false;
      let pushed = false;
      const run = (args: string[]): GitAnswer => {
        if (fail && args[0] === "push") {
          pushed = true;
          return { status: 1, stdout: "", stderr: "connection refused" };
        }
        if (pushed && args[0] === "ls-remote") {
          if (verification === "unreachable") return { status: 1, stdout: "", stderr: "DNS failure" };
          if (verification === "other-holder") return { status: 0, stdout: `other-sha\t${dispatchClaimRef("T-FAIL")}\n`, stderr: "" };
        }
        return { status: 0, stdout: work.git(...args), stderr: "" };
      };
      const reserver = asyncMode ? gitDispatchClaimReserverAsync({ run: async (args) => run(args) }) : gitDispatchClaimReserver({ run });
      const anchor = await reserver.mintAnchor();
      assert.equal(await reserver.attempt("T-FAIL", anchor), "created");
      fail = true;
      const rows: unknown[] = [];
      const lease = holdDispatchClaim("T-FAIL", reserver, anchor, { intervalMs: 10, log: (step, fields) => rows.push({ step, ...fields }) });
      t.mock.timers.tick(10);
      assert.equal(await lease.stop(), anchor);
      assert.deepEqual(rows, [{
        step: "dispatch.claim_renew_failed", ref: dispatchClaimRef("T-FAIL"),
        held: anchor, outcome: "unreachable", stderr: "connection refused",
      }]);
      assert.equal(origin.git("rev-parse", dispatchClaimRef("T-FAIL")), anchor);
    }
  }
});
