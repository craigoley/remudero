/**
 * W1-T18863: A REPLY WAKES THE DAEMON THAT ASKED.
 *
 * OBSERVED 2026-12-25: every product's questions are asked in one shared repository. Three replies to remudero-site's question
 * (issue 7416) woke the shared repository's daemon, and remudero-site's own daemon slept on over them for hours. A delivery was
 * routed by the repository the comment is in, and never by the one that the issue records as the asker. These tests post signed
 * deliveries to the real hook listener, and hand the marker it writes to the script that a parked daemon asks every five seconds.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { escalationCodeRepository, renderIssueBody, withCodeRepositoryField, type Escalation } from "#src/lib/escalate.js";
import { consumeSweepWakeMarker, escalationAskerRepository, githubDeliveryDedupPath, readSweepWakeMarker, sweepWakeMarkerPath } from "#src/lib/github-event-wake.js";
import { createGithubHookServer, type GithubHookListenerMessage } from "#src/lib/github-hook-listener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SECRET = "w1-t18863-secret";
const CORE = "acme/engine";
const SHARED = "acme/questions";
const PRODUCT = "acme/product";
const REPOSITORIES = [CORE, SHARED, PRODUCT];

/** The body that a product's question gets in the shared repository, from the code that writes it. */
function question(asker: string | undefined, detail = "Which one?"): string {
  const body = renderIssueBody({
    class: "GRILL", taskId: "PLAN-expand", summary: "a question", detail,
    options: [{ label: "keep", detail: "change nothing" }], recommendation: "keep",
  } as unknown as Escalation);
  return asker === undefined ? body : withCodeRepositoryField(body, asker);
}

interface Delivery { body?: string; repository?: string; login?: string; event?: string }

function delivery({ body = question(PRODUCT), repository = SHARED, login = "operator", event = "issue_comment" }: Delivery): { event: string; payload: string } {
  return { event, payload: JSON.stringify({
    action: event === "issue_comment" ? "created" : "completed",
    repository: { full_name: repository },
    issue: { number: 7, body, labels: [{ name: "needs-human" }] },
    comment: { author_association: "MEMBER", user: { login, type: "User" }, body: "keep" },
    ...(event === "check_run" ? { check_run: { name: "unit", head_sha: "a".repeat(40), conclusion: "success" } } : {}),
  }) };
}

/** The supervisor's hook listener with one state folder for each repository's daemon. */
async function fleet(t: TestContext) {
  const root = ownedFixtureDir(t, "rmd-w18863-").dir;
  const dirs = Object.fromEntries(REPOSITORIES.map((name) => [name, join(root, name.split("/")[1]!)])) as Record<string, string>;
  for (const dir of Object.values(dirs)) mkdirSync(join(dir, "state"), { recursive: true });
  const secretFile = join(root, "secret");
  writeFileSync(secretFile, `${SECRET}\n`);
  const messages: GithubHookListenerMessage[] = [];
  const hook = createGithubHookServer({ secretFile, post: (message) => messages.push(message) });
  await new Promise<void>((resolve) => hook.server.listen(0, "127.0.0.1", resolve));
  t.after(() => hook.stop());
  hook.configure({
    repository: CORE, dedupPath: githubDeliveryDedupPath(dirs[CORE]!), dedupCapacity: 50, semanticCheckMode: "shadow", aggregateCheckNames: ["ci-gate"],
    operatorGithubLogins: ["operator"], markerPaths: Object.fromEntries(REPOSITORIES.map((name) => [name, sweepWakeMarkerPath(dirs[name]!)])),
  });
  const url = `http://127.0.0.1:${(hook.server.address() as AddressInfo).port}/v1/hooks/github`;
  let sent = 0;
  const post = async (input: Delivery, id = `delivery-${(sent += 1)}`): Promise<unknown> => {
    const { event, payload } = delivery(input);
    const res = await fetch(url, { method: "POST", body: payload, headers: {
      "content-type": "application/json", "x-github-delivery": id, "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(payload, "utf8").digest("hex")}`,
    } });
    return res.json();
  };
  /** The repositories whose daemon has a wake waiting, taking each one. */
  const woken = () => REPOSITORIES.filter((name) => consumeSweepWakeMarker(sweepWakeMarkerPath(dirs[name]!)) !== undefined);
  const accepted = () => messages.flatMap((m) => (m.kind === "log" && m.step === "github.wake.accepted" ? [m.extra!] : []));
  return { root, dirs, post, woken, accepted };
}

test("W1-T18863 criterion 1: an operator's reply in the shared repository also wakes the daemon that asked", async (t) => {
  const { dirs, post, woken, accepted } = await fleet(t);
  assert.deepEqual(await post({}, "reply"), { accepted: true });
  const marker = readSweepWakeMarker(sweepWakeMarkerPath(dirs[PRODUCT]!));
  assert.deepEqual([marker?.deliveryId, marker?.event, marker?.repository], ["reply", "issue_comment", PRODUCT]);
  assert.equal(readSweepWakeMarker(sweepWakeMarkerPath(dirs[SHARED]!))?.repository, SHARED, "the shared repository's own marker is as before");
  assert.deepEqual(woken(), [SHARED, PRODUCT]);
  assert.equal(accepted().at(-1)?.answers_repository, PRODUCT);
});

test("W1-T18863 criterion 1: the row names the asker even while the shared repository's wake is still waiting", async (t) => {
  const { post, accepted } = await fleet(t);
  await post({ body: question(undefined) });
  const before = accepted().length;
  await post({});
  assert.deepEqual(accepted().slice(before).map((row) => row.answers_repository), [PRODUCT]);
});

test("W1-T18863 criterion 2: a parked daemon starts work on the reply to its own question", async (t) => {
  const { root, dirs, post } = await fleet(t);
  const state = join(dirs[PRODUCT]!, "state");
  const parked = join(state, "idle-starved.marker");
  writeFileSync(parked, "2026-12-25T00:57:05.000Z\n");
  utimesSync(parked, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const probe = () => spawnSync("bash", [join(process.cwd(), "deploy/idle-starved-probe.sh"), PRODUCT, root, "a".repeat(40), state,
    "2026-12-25T00:57:05.000Z", parked, root, "local"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(probe().status, 0, "nothing to do yet");
  await post({ body: question(CORE) });
  assert.equal(probe().status, 0, "another product's answer is not this daemon's work");
  await post({});
  const woke = probe();
  assert.equal(woke.status, 10, woke.stderr);
});

test("W1-T18863 criterion 3: no other delivery wakes a daemon beside the repository's own", async (t) => {
  const { dirs, post, woken } = await fleet(t);
  const cases: [string, Delivery, string[]][] = [
    ["a comment by someone else", { login: "stranger" }, []],
    ["a question that names no asker", { body: question(undefined) }, [SHARED]],
    ["an asker that no daemon here works for", { body: question("acme/retired") }, [SHARED]],
    ["the shared repository's own question", { body: question(SHARED) }, [SHARED]],
    ["a check on the shared repository", { event: "check_run" }, [SHARED]],
  ];
  for (const [why, input, expected] of cases) {
    await post(input);
    assert.deepEqual(woken(), expected, why);
  }
  await post({}, "twice");
  assert.deepEqual(woken(), [SHARED, PRODUCT]);
  assert.deepEqual(await post({}, "twice"), { duplicate: true });
  assert.deepEqual(woken(), [], "a delivery that GitHub sends again wakes nobody again");
  assert.equal(existsSync(join(dirs[CORE]!, "state", "SWEEP_WAKE_REQUESTED")), false);
});

test("W1-T18863 criterion 4: the asker is read from the field that the issue writer records, and not from a quoted one", () => {
  const plain = question(PRODUCT);
  const quoted = question(PRODUCT, "The old body read:\n\n**Code-Repository:** acme/other\n\nWhich one?");
  for (const [why, body] of [["plain", plain], ["quoted", quoted], ["CRLF", plain.replaceAll("\n", "\r\n")]] as const) {
    assert.equal(escalationAskerRepository({ issue: { body } }), PRODUCT, why);
    assert.equal(escalationCodeRepository(body), PRODUCT, `${why}: the issue reader agrees`);
  }
  for (const body of [undefined, null, 7, "", question(undefined)]) assert.equal(escalationAskerRepository({ issue: { body } }), undefined);
  assert.equal(escalationAskerRepository(null), undefined);
});
