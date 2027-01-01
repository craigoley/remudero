// Building the synchronous issue gateway asked GitHub whether its repository is private, on the daemon's loop, in every sweep pass
// that built one. Most passes file nothing. The question is now asked when the gateway is first used, and its answer still decides.
import assert from "node:assert/strict";
import { test } from "node:test";

import { escalateAsync, ghIssueGateway, issueGatewayRepository, issueGatewayUnfiled, tryEscalate, type Escalation } from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOTICE: Escalation = {
  class: "MANUAL", taskId: "W1-T7", summary: "A decision is needed", detail: "Choose one.",
  options: [{ label: "retry", detail: "try again" }], recommendation: "retry",
};
const VISIBILITY = "--jq .private";

/** A gateway routed to `repository`, whose visibility read answers `answer`, and every `gh` call it made. */
function routed(repository: string, answer: string) {
  const calls: string[] = [];
  const gateway = ghIssueGateway("acme", "product", {
    destination: () => ({ outcome: "named", repository, checkPrivate: true }),
    exec: (args) => {
      calls.push(args.join(" "));
      if (args.at(-1) === ".private") return answer;
      if (args[0] === "issue") return `https://github.com/${repository}/issues/1`;
      return args[0] === "label" ? "" : "[]";
    },
  });
  return { gateway, calls };
}

test("building an issue gateway asks GitHub nothing, and its first use reads the visibility before anything else", () => {
  const { gateway, calls } = routed("acme/private-first-use", "true");
  assert.equal(calls.length, 0, "a pass that files nothing makes no call");
  assert.equal(withLiveWritesAllowed(() => gateway.create("A title", "a body", [])), "https://github.com/acme/private-first-use/issues/1");
  assert.ok(calls[0]!.endsWith(VISIBILITY), "the visibility is read before the issue is filed");
  assert.equal(calls.filter((call) => call.endsWith(VISIBILITY)).length, 1, "and once for the gateway");
  assert.equal(issueGatewayRepository(gateway), "acme/private-first-use");
  assert.equal(issueGatewayUnfiled(gateway), undefined);
  assert.deepEqual(Object.keys({ ...gateway }).sort(), Object.keys(gateway).sort(), "a copy carries every method");
});

test("a gateway whose repository turns out to be public files nothing and says why", (t) => {
  const { gateway, calls } = routed("acme/public-first-use", "false");
  const ledger = writeLedger([], { scope: t });
  assert.equal(withLiveWritesAllowed(() => tryEscalate(NOTICE, { issues: gateway, ledgerPath: ledger.path, runId: "R1" })), null);
  assert.ok(calls.length > 0 && calls.every((call) => call.endsWith(VISIBILITY)), "no issue call is made");
  assert.equal(issueGatewayUnfiled(gateway), "escalation-repository-public");
  assert.equal(issueGatewayRepository(gateway), undefined);
  assert.deepEqual(gateway.listOpen?.("needs-human"), []);
  assert.throws(() => gateway.create("A title", "a body", []), /no escalation issue is filed: escalation-repository-public/);
});

test("an awaited escalation through such a gateway still files through its asynchronous form", async (t) => {
  const url = "https://github.com/acme/private-awaited/issues/1";
  const ledger = writeLedger([], { scope: t });
  await withGhShim([{ when: VISIBILITY, stdout: "true" }, { when: "issues?labels=", stdout: "[]" }, { when: "issue create", stdout: url }], async (shim) => {
    const gateway = ghIssueGateway("acme", "product", { destination: () => ({ outcome: "named", repository: "acme/private-awaited", checkPrivate: true }) });
    assert.deepEqual(shim.calls(), []);
    let synchronous = 0;
    const watched = Object.getOwnPropertyDescriptor(gateway, "create")!;
    Object.defineProperty(gateway, "create", { ...watched, get: () => { synchronous += 1; return watched.get!.call(gateway) as unknown; } });
    assert.equal(await withLiveWritesAllowed(() => escalateAsync(NOTICE, { issues: gateway as never, ledgerPath: ledger.path, runId: "R1" })), url);
    assert.equal(synchronous, 0, "the synchronous create is never reached");
  });
});
