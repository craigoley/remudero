/**
 * W1-T15280: the operator's reply on a needs-human escalation wakes the sweep early.
 * OBSERVED 2026-11-28: craigoley is a GitHub organization, so its admin cao825 comments with author_association
 * MEMBER, never OWNER. isOwnerEscalationReply accepted only OWNER, so the operator's reply never woke the sweep; the
 * polling reader (escalation-answers.ts) did accept it through config.operatorGithubLogins, so only the wake was lost.
 * The wake now uses the reader's rule: a configured login list wins, matched case-insensitively; without one, OWNER.
 * Both webhook surfaces carry the list: serve's own route and the supervisor's hook listener (W1-T14986).
 * Production serve's config has no list (deploy/serve-container.sh mounts none), so the daemon publishes its own to
 * <root>/state/OPERATOR_GITHUB_LOGINS at boot and serve falls back to it (criterion 4).
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isGithubHookConfig, type GithubHookConfig } from "#src/lib/github-delivery-accept.js";
import {
  consumeSweepWakeMarker,
  createDeliveryDedupStore,
  createGitHubEventWakeHandler,
  githubDeliveryChecks,
  githubDeliveryDedupPath,
  isOwnerEscalationReply,
  sweepWakeMarkerPath,
} from "#src/lib/github-event-wake.js";
import { createGithubHookServer } from "#src/lib/github-hook-listener.js";
import {
  operatorGithubLoginsPath,
  publishOperatorGithubLogins,
  readOperatorGithubLogins,
} from "#src/lib/operator-github-logins.js";
import type { Plan } from "#src/lib/plan.js";
import { buildServeServer, githubHookConfigOf, resolveConsoleSha, type ServeDeps } from "#src/lib/serve.js";
import { createService } from "#src/lib/service.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const SECRET = "w1-teventwake-secret";
const REPOSITORY = "craigoley/remudero";
const OPERATORS = ["cao825"] as const;

interface Reply { association?: string; login?: string; type?: string; labels?: string[]; action?: string }

function reply(r: Reply = {}): Record<string, unknown> {
  return {
    action: r.action ?? "created",
    repository: { full_name: REPOSITORY },
    issue: { number: 7573, labels: (r.labels ?? ["needs-human", "needs-question"]).map((name) => ({ name })) },
    comment: { author_association: r.association ?? "MEMBER", user: { login: r.login ?? "Cao825", type: r.type ?? "User" }, body: "revise-spec" },
  };
}

function headers(body: string, id: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-github-delivery": id,
    "x-github-event": "issue_comment",
    "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`,
  };
}

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}eventwake-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  return root;
}

/** Serve's own POST /v1/hooks/github route, on an ephemeral port. */
async function serveRoute(t: TestContext, root: string, operatorGithubLogins?: readonly string[]) {
  const route = createGitHubEventWakeHandler({
    secret: SECRET, repository: REPOSITORY, markerPath: sweepWakeMarkerPath(root), dedup: createDeliveryDedupStore(50), log: () => {},
    ...(operatorGithubLogins ? { operatorGithubLogins } : {}),
  });
  const server = createService({ tokens: { read: "read", write: "write" }, routes: [route] });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}${route.path}`;
}

/** The supervisor's hook listener (github-hook-listener.ts), built in this thread, with `config` pushed to it. */
async function hookListener(t: TestContext, root: string) {
  const secretFile = join(root, "webhook-secret");
  writeFileSync(secretFile, `${SECRET}\n`);
  const hook = createGithubHookServer({ secretFile, post: () => {} });
  await new Promise<void>((resolve) => hook.server.listen(0, "127.0.0.1", resolve));
  t.after(() => hook.stop());
  const config: GithubHookConfig = {
    repository: REPOSITORY, markerPaths: { [REPOSITORY]: sweepWakeMarkerPath(root) }, dedupPath: githubDeliveryDedupPath(root),
    dedupCapacity: 50, semanticCheckMode: "shadow", aggregateCheckNames: ["ci-gate"],
  };
  return { url: `http://127.0.0.1:${(hook.server.address() as AddressInfo).port}/v1/hooks/github`, configure: hook.configure, config };
}

async function post(url: string, payload: Record<string, unknown>, id: string): Promise<unknown> {
  const body = JSON.stringify(payload);
  const res = await fetch(url, { method: "POST", headers: headers(body, id), body });
  return res.json();
}

/** Posts one delivery and says whether it armed the wake marker (consuming it, so each case starts clear). */
async function wakes(url: string, root: string, payload: Record<string, unknown>, id: string): Promise<boolean> {
  const answer = await post(url, payload, id);
  const marker = consumeSweepWakeMarker(sweepWakeMarkerPath(root));
  assert.equal(marker !== undefined, JSON.stringify(answer) === JSON.stringify({ accepted: true }), `${id}: the answer and the marker agree`);
  return marker?.deliveryId === id;
}

test("W1-T15280 criterion 1: a MEMBER reply by a configured operator login on a needs-human issue wakes", async (t) => {
  assert.equal(isOwnerEscalationReply("issue_comment", "created", reply(), OPERATORS), true,
    "the organization admin's MEMBER reply, its login matched case-insensitively");
  assert.equal(githubDeliveryChecks(undefined, undefined, OPERATORS).wakes("issue_comment", "created", reply()), true,
    "the checks both webhook surfaces share carry the list");

  const routeRoot = scratch(t);
  const route = await serveRoute(t, routeRoot, OPERATORS);
  assert.equal(await wakes(route, routeRoot, reply(), "route-operator-reply"), true, "serve's own route wakes the sweep");

  const hookRoot = scratch(t);
  const hook = await hookListener(t, hookRoot);
  const pushed = { ...hook.config, operatorGithubLogins: [...OPERATORS] };
  assert.equal(isGithubHookConfig(pushed), true, "a pushed config carrying the list is taken");
  hook.configure(pushed);
  assert.equal(await wakes(hook.url, hookRoot, reply(), "hook-operator-reply"), true, "the supervisor's hook listener wakes the sweep");
  hook.configure({ ...hook.config, operatorGithubLogins: [...OPERATORS] });
  assert.equal(await wakes(hook.url, hookRoot, reply(), "hook-same-list"), true, "a re-push of the same list keeps the operator's wake");

  const pushedByServe = githubHookConfigOf({
    fleetControlRoot: hookRoot, questionsRoot: hookRoot, instances: { registryPath: join(hookRoot, "absent.yaml") },
    githubEventWake: { repository: REPOSITORY, operatorGithubLogins: OPERATORS },
  });
  assert.deepEqual(pushedByServe?.operatorGithubLogins, [...OPERATORS], "serve pushes config.json's list to the listener");

  // Production serve's own config has no list: the daemon's published one is what it pushes.
  const sharedRoot = scratch(t);
  assert.equal(publishOperatorGithubLogins(sharedRoot, OPERATORS), true, "the daemon publishes its list at boot");
  const pushedFromProjection = githubHookConfigOf({
    fleetControlRoot: sharedRoot, questionsRoot: sharedRoot, instances: { registryPath: join(sharedRoot, "absent.yaml") },
    githubEventWake: { repository: REPOSITORY },
  });
  assert.deepEqual(pushedFromProjection?.operatorGithubLogins, [...OPERATORS], "serve with no list of its own pushes the daemon's");
});

test("W1-T15280 criterion 2: no other comment wakes, and without a configured list only OWNER does", async (t) => {
  const refused: Array<[string, Reply]> = [
    ["a non-operator MEMBER", { login: "someone-else" }],
    ["a bot posting under the operator login", { type: "Bot" }],
    ["a lower-case bot type", { type: "bot" }],
    ["the operator on an issue that is not needs-human", { labels: ["bug"] }],
    ["the operator's edited comment", { action: "edited" }],
  ];
  for (const [why, r] of refused) {
    assert.equal(isOwnerEscalationReply("issue_comment", r.action ?? "created", reply(r), OPERATORS), false, why);
  }
  const loginless = reply();
  delete ((loginless.comment as Record<string, unknown>).user as Record<string, unknown>).login;
  assert.equal(isOwnerEscalationReply("issue_comment", "created", loginless, OPERATORS), false, "a comment with no login");
  assert.equal(isOwnerEscalationReply("issue_comment", "created", null, OPERATORS), false, "a bodiless delivery never wakes");
  assert.equal(isOwnerEscalationReply("pull_request", "created", reply(), OPERATORS), false, "only an issue_comment can");

  // No configured list: origin/main's rule, OWNER only.
  assert.equal(isOwnerEscalationReply("issue_comment", "created", reply({ association: "OWNER" })), true, "positive control: OWNER");
  assert.equal(isOwnerEscalationReply("issue_comment", "created", reply()), false, "a MEMBER, even the operator's login");
  assert.equal(isOwnerEscalationReply("issue_comment", "created", reply({ association: "OWNER", type: "Bot" })), false, "a bot OWNER");

  const routeRoot = scratch(t);
  const route = await serveRoute(t, routeRoot, OPERATORS);
  for (const [i, [why, r]] of refused.entries()) {
    assert.equal(await wakes(route, routeRoot, reply(r), `route-refused-${i}`), false, `serve's route: ${why}`);
  }
  const unlisted = scratch(t);
  const plainRoute = await serveRoute(t, unlisted);
  assert.equal(await wakes(plainRoute, unlisted, reply(), "no-list-member"), false, "no list: the operator's MEMBER reply does not wake");
  assert.equal(await wakes(plainRoute, unlisted, reply({ association: "OWNER" }), "no-list-owner"), true, "no list: OWNER wakes");

  const hookRoot = scratch(t);
  const hook = await hookListener(t, hookRoot);
  hook.configure({ ...hook.config, operatorGithubLogins: [...OPERATORS] });
  assert.equal(await wakes(hook.url, hookRoot, reply({ login: "someone-else" }), "hook-non-operator"), false, "the listener: a non-operator MEMBER");
  hook.configure(hook.config);
  assert.equal(await wakes(hook.url, hookRoot, reply(), "hook-no-list"), false, "the listener with no list: the MEMBER reply does not wake");
  assert.equal(await wakes(hook.url, hookRoot, reply({ association: "OWNER" }), "hook-owner"), true, "the listener with no list: OWNER wakes");
});

test("W1-T15280 criterion 3: a configured list wins over OWNER, as in the escalation reader", async (t) => {
  assert.equal(isOwnerEscalationReply("issue_comment", "created", reply({ association: "OWNER", login: "repo-owner" }), OPERATORS), false,
    "an OWNER the configured list does not name: the reader would refuse the answer, so it wakes nothing");

  const hookRoot = scratch(t);
  const hook = await hookListener(t, hookRoot);
  assert.equal(isGithubHookConfig({ ...hook.config, operatorGithubLogins: [7] }), false, "a pushed list of non-strings is refused");
  hook.configure({ ...hook.config, operatorGithubLogins: [...OPERATORS] });
  assert.equal(await wakes(hook.url, hookRoot, reply({ association: "OWNER", login: "repo-owner" }), "hook-unlisted-owner"), false,
    "the listener: an unlisted OWNER");
  assert.equal(await wakes(hook.url, hookRoot, reply(), "hook-listed"), true, "positive control: the listed operator wakes");
  hook.configure(hook.config);
  assert.equal(await wakes(hook.url, hookRoot, reply(), "hook-list-dropped"), false, "a push that drops the list falls back to OWNER only");
});

/** Serve's githubHookConfigOf with serve's own config naming no operator list, as production serve's never does. */
function serveHookConfig(root: string): GithubHookConfig | undefined {
  return githubHookConfigOf({
    fleetControlRoot: root, questionsRoot: root, instances: { registryPath: join(root, "absent.yaml") },
    githubEventWake: { repository: REPOSITORY },
  });
}

test("W1-T15280 criterion 4: serve with no list of its own uses the daemon's published one, and only that", async (t) => {
  // The daemon's boot projection, in the state directory both processes share.
  const root = scratch(t);
  assert.equal(publishOperatorGithubLogins(root, OPERATORS), true);
  assert.deepEqual(JSON.parse(readFileSync(operatorGithubLoginsPath(root), "utf8")), { operatorGithubLogins: ["cao825"] });
  assert.deepEqual(readOperatorGithubLogins(root), ["cao825"]);

  // The listener: serve's 60 s push carries the projection, and cao825's MEMBER reply wakes.
  const pushed = serveHookConfig(root);
  assert.ok(pushed, "serve takes webhooks");
  assert.deepEqual(pushed.operatorGithubLogins, ["cao825"], "githubHookConfigOf falls back to the daemon's list");
  assert.equal(isGithubHookConfig(pushed), true);
  const hook = await hookListener(t, root);
  hook.configure({ ...hook.config, operatorGithubLogins: pushed.operatorGithubLogins });
  assert.equal(await wakes(hook.url, root, reply(), "projection-hook-member"), true, "the listener wakes on the operator's MEMBER reply");
  assert.equal(await wakes(hook.url, root, reply({ login: "someone-else" }), "projection-hook-other"), false, "and on no other MEMBER");

  // Serve's own route, built from what serveCommand passes: no list of its own, so the projection is read per delivery.
  const served = await servedGateway(t, root);
  assert.equal(await wakes(served.url, root, reply(), "projection-route-member"), true, "serve's route wakes on the operator's MEMBER reply");

  // Serve's own list, when it has one, wins over the projection.
  const own = githubHookConfigOf({
    fleetControlRoot: root, questionsRoot: root, instances: { registryPath: join(root, "absent.yaml") },
    githubEventWake: { repository: REPOSITORY, operatorGithubLogins: ["serve-operator"] },
  });
  assert.deepEqual(own?.operatorGithubLogins, ["serve-operator"]);

  // A daemon with no list publishes null; a missing, unreadable or malformed projection is no list: OWNER only.
  const unset = scratch(t);
  assert.equal(publishOperatorGithubLogins(unset, undefined), true);
  assert.deepEqual(JSON.parse(readFileSync(operatorGithubLoginsPath(unset), "utf8")), { operatorGithubLogins: null });
  const missing = scratch(t);
  const unreadable = scratch(t);
  mkdirSync(operatorGithubLoginsPath(unreadable));
  const malformed: Array<[string, string]> = [
    ["not JSON", "{"], ["a bare list", "[\"cao825\"]"], ["an empty list", '{"operatorGithubLogins":[]}'],
    ["a non-string login", '{"operatorGithubLogins":["cao825",7]}'], ["an empty login", '{"operatorGithubLogins":[""]}'],
    ["JSON null", "null"],
  ];
  const noList: Array<[string, string]> = [["a null list", unset], ["a missing file", missing], ["an unreadable file", unreadable]];
  for (const [why, content] of malformed) {
    const r = scratch(t);
    writeFileSync(operatorGithubLoginsPath(r), content);
    noList.push([why, r]);
  }
  for (const [why, r] of noList) {
    assert.equal(readOperatorGithubLogins(r), undefined, `${why} reads as no list`);
    const config = serveHookConfig(r);
    assert.equal(config !== undefined && "operatorGithubLogins" in config, false, `${why}: serve pushes no list`);
  }
  const ownerOnly = await hookListener(t, unset);
  ownerOnly.configure(serveHookConfig(unset)!);
  assert.equal(await wakes(ownerOnly.url, unset, reply(), "null-member"), false, "null: the operator's MEMBER reply does not wake");
  assert.equal(await wakes(ownerOnly.url, unset, reply({ association: "OWNER" }), "null-owner"), true, "null: OWNER wakes");
  const missingRoute = await servedGateway(t, missing);
  assert.equal(await wakes(missingRoute.url, missing, reply(), "missing-member"), false, "missing: serve's route keeps OWNER only");
  assert.equal(await wakes(missingRoute.url, missing, reply({ association: "OWNER" }), "missing-owner"), true, "missing: OWNER wakes");

  // A failed publish is logged and reported, never thrown: the daemon's boot goes on.
  const blocked = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}eventwake-`));
  t.after(() => rmSync(blocked, { recursive: true, force: true }));
  writeFileSync(join(blocked, "state"), "a file where the state directory belongs\n");
  const logged: string[] = [];
  assert.equal(publishOperatorGithubLogins(blocked, OPERATORS, (step) => logged.push(step)), false);
  assert.deepEqual(logged, ["daemon.operator_github_logins_publish_failed"]);
  assert.equal(publishOperatorGithubLogins(blocked, OPERATORS), false, "the default log is silent");
});

/**
 * Serve's real gateway (buildServeServer) over the deps serveCommand builds: `githubEventWake` carries serve's OWN
 * config list and nothing else (undefined in production, where serve's config names none). The route and the
 * listener's config push must read the daemon's published list when they decide, not at boot.
 */
async function servedGateway(t: TestContext, root: string, ownList?: readonly string[]) {
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const plan: Plan = { tasks: [], byId: new Map() };
  const deps: ServeDeps = {
    board: { plan, ledgerPath, github: fakeGitHub() },
    panelGraph: { root, planPath: join(root, "plan", "tasks.yaml"), ledgerPath, github: { prView: () => null }, statusGithub: fakeGitHub(), ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath,
    issues: { close: () => {} },
    fleetControlRoot: root,
    questionsRoot: root,
    tokens: { read: "wake-read", write: "wake-write" },
    consoleSha: resolveConsoleSha(),
    daemonHealth: { exec: () => "{}", statfs: () => ({ bavail: 1, bsize: 1 }) },
    staleExitSeams: { scheduleRecheck: () => () => {}, exit: () => {} },
    incidentInvariants: { setInterval: ((() => 0) as unknown) as typeof setInterval, clearInterval: () => {} },
    githubEventWake: { secret: SECRET, repository: REPOSITORY, ...(ownList ? { operatorGithubLogins: ownList } : {}) },
  };
  const server = buildServeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/hooks/github`, push: () => githubHookConfigOf(deps) };
}

test("W1-T15280 criterion 2: a daemon republish that drops the operator stops that MEMBER's wake with no serve restart", async (t) => {
  const root = scratch(t);
  assert.equal(publishOperatorGithubLogins(root, OPERATORS), true, "the daemon's first boot publishes cao825");
  const served = await servedGateway(t, root);
  const hook = await hookListener(t, root);
  hook.configure(served.push()!);
  assert.equal(await wakes(served.url, root, reply(), "drop-route-before"), true, "positive control: serve's route wakes on cao825");
  assert.equal(await wakes(hook.url, root, reply(), "drop-hook-before"), true, "positive control: the listener wakes on cao825");

  // The operator unsets the list and restarts the daemon, which republishes null; serve keeps running.
  assert.equal(publishOperatorGithubLogins(root, undefined), true);
  hook.configure(served.push()!);
  assert.equal(await wakes(served.url, root, reply(), "drop-route-null"), false, "serve's route: the dropped MEMBER no longer wakes");
  assert.equal(await wakes(hook.url, root, reply(), "drop-hook-null"), false, "the listener after the next 60 s push: no longer wakes");
  assert.equal(await wakes(served.url, root, reply({ association: "OWNER" }), "drop-route-owner"), true, "null: OWNER wakes, as on origin/main");
  assert.equal(await wakes(hook.url, root, reply({ association: "OWNER" }), "drop-hook-owner"), true, "null on the listener: OWNER wakes");

  // A republish that names someone else removes cao825 the same way.
  assert.equal(publishOperatorGithubLogins(root, ["someone-else"]), true);
  hook.configure(served.push()!);
  assert.equal(await wakes(served.url, root, reply(), "drop-route-other"), false, "serve's route: a removed login does not wake");
  assert.equal(await wakes(hook.url, root, reply(), "drop-hook-other"), false, "the listener: a removed login does not wake");
  assert.equal(await wakes(served.url, root, reply({ login: "someone-else" }), "drop-route-new"), true, "the login the daemon now names does");
});

test("W1-T15280 criterion 4: a daemon republish of a new list starts waking with no serve restart; serve's own list still wins", async (t) => {
  const root = scratch(t);
  const served = await servedGateway(t, root);
  const hook = await hookListener(t, root);
  hook.configure(served.push()!);
  assert.equal(await wakes(served.url, root, reply(), "new-route-before"), false, "nothing published yet: serve's route keeps OWNER only");
  assert.equal(await wakes(hook.url, root, reply(), "new-hook-before"), false, "and so does the listener");

  // The daemon boots after serve and publishes cao825: the very next delivery and the next push see it.
  assert.equal(publishOperatorGithubLogins(root, OPERATORS), true);
  hook.configure(served.push()!);
  assert.equal(await wakes(served.url, root, reply(), "new-route-after"), true, "serve's route wakes on the newly published login");
  assert.equal(await wakes(hook.url, root, reply(), "new-hook-after"), true, "the listener wakes after the next push");

  // Serve's own configured list overrides whatever the daemon publishes, on both surfaces.
  const ownRoot = scratch(t);
  assert.equal(publishOperatorGithubLogins(ownRoot, OPERATORS), true);
  const own = await servedGateway(t, ownRoot, ["serve-operator"]);
  const ownHook = await hookListener(t, ownRoot);
  ownHook.configure(own.push()!);
  assert.deepEqual(own.push()?.operatorGithubLogins, ["serve-operator"]);
  assert.equal(await wakes(own.url, ownRoot, reply(), "own-route-published"), false, "serve's own list wins over the published cao825");
  assert.equal(await wakes(ownHook.url, ownRoot, reply(), "own-hook-published"), false, "on the listener too");
  assert.equal(await wakes(own.url, ownRoot, reply({ login: "serve-operator" }), "own-route-own"), true, "serve's own operator wakes");
  assert.equal(await wakes(ownHook.url, ownRoot, reply({ login: "serve-operator" }), "own-hook-own"), true, "on the listener too");
});
