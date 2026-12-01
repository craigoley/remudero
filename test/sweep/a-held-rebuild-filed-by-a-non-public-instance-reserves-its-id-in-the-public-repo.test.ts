import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

import type { Config } from "#src/lib/config.js";
import { landingIdentity } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planRoundExhaustedRemedy } from "#src/lib/parked-pr-remedy.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { buildSweepEffects } from "#src/lib/sweep.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OWNER = "craigoley";
const PUBLIC = "remudero";
const OPS = "remudero-ops";
const PUBLIC_ID = "W1-T15151";
const reservationRef = (id: string) => `refs/rmd-id/${id}`;

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "held-rebuild-reservation");
  const publicCheckout = originWithClone(join(root, PUBLIC), {
    scope: t, seed: { "plan/tasks.yaml": "- id: W1-T15150\n" },
  });
  mkdirSync(join(root, "repos"));
  const opsCheckout = originWithClone(join(root, "repos", OPS), {
    scope: t, seed: { "plan/tasks.yaml": "- id: W1-T15100\n" },
  });
  for (const { clone } of [publicCheckout, opsCheckout]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  const gitCalls: string[][] = [];
  const host = (repo = OPS, preflight?: () => PlanPrPreflightResult) => buildSweepEffects({
    owner: OWNER, repo, localRepoName: PUBLIC, repoRoot: publicCheckout.clone.dir,
    config: { root } as Config, ledgerPath: join(root, "ledger.ndjson"), runId: "reservation-fixture",
    plan: { tasks: [], byId: new Map() } as never, ciGateRequired: [], log: () => {},
    planRepairGitImpl: (file, args) => {
      gitCalls.push([...args]);
      return execFileSync(file, [...args], { encoding: "utf8", stdio: "pipe" }) as string;
    },
    reloadPlanForFixImpl: () => undefined, readJsonImpl: async () => assert.fail("unexpected GitHub read"),
    ...(preflight === undefined ? {} : { planPrPreflightImpl: preflight }),
  }).parkedPr!;
  return { root, publicCheckout, opsCheckout, host, gitCalls };
}

test("W1-T15157 criterion 1: the ops sweep mints from the public plan and pushes the public reservation", async t => {
  const { publicCheckout, opsCheckout, host } = fixture(t);
  const ops = host();
  const id = await ops.reserveTaskId(ops.planFilingTarget!);
  const publicRef = publicCheckout.origin.git("ls-remote", ".", reservationRef(id));
  const opsRef = opsCheckout.origin.git("ls-remote", ".", reservationRef(id));
  assert.deepEqual({ id, onPublic: publicRef !== "", onOps: opsRef !== "" },
    { id: PUBLIC_ID, onPublic: true, onOps: false });
  const expectedBranch = landingIdentity({ family: "task-files", targetRepository: { owner: OWNER, repo: OPS },
    sourceRepository: { owner: OWNER, repo: PUBLIC } }).branch;
  assert.match(publicCheckout.origin.git("show", "-s", "--format=%B", reservationRef(id)),
    new RegExp(`^rmd-id holder branch=${expectedBranch} `, "m"));
});

test("W1-T15157 criterion 2: a restarted ops sweep recovers the public reservation by its anchor", async t => {
  const { publicCheckout, opsCheckout, host } = fixture(t);
  const ref = reservationRef(PUBLIC_ID);
  const anchor = publicCheckout.origin.git("rev-parse", "main");
  const otherAnchor = opsCheckout.origin.git("rev-parse", "main");
  assert.notEqual(otherAnchor, anchor);
  publicCheckout.origin.git("update-ref", ref, anchor);
  opsCheckout.origin.git("update-ref", ref, otherAnchor);

  const restarted = host();
  assert.equal(await restarted.reservationHeld!(PUBLIC_ID, anchor, restarted.planFilingTarget!), true);
  assert.equal(await restarted.reservationHeld!(PUBLIC_ID, otherAnchor, restarted.planFilingTarget!), false);
});

test("W1-T15157 criterion 3: the public sweep keeps its checkout, reservation argv and landing holder", async t => {
  const { root, publicCheckout, host } = fixture(t);
  const publicHost = host(PUBLIC);
  const trace = join(root, "git-trace.jsonl");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  });

  let anchor: string | undefined;
  const id = await publicHost.reserveTaskId(publicHost.planFilingTarget!, (_id, sha) => { anchor = sha; });
  assert.equal(id, PUBLIC_ID);
  assert.ok(anchor);
  assert.equal(await publicHost.reservationHeld!(id, anchor, publicHost.planFilingTarget!), true);
  const ref = reservationRef(id);
  const calls = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line) as { event: string; argv?: string[] })
    .flatMap(entry => entry.event === "start" && entry.argv?.[1] === "-C" ? [entry.argv.slice(1)] : [])
    .filter(argv => ["ls-remote", "hash-object", "commit-tree", "push"].includes(argv[2]!));
  const message = publicCheckout.origin.git("show", "-s", "--format=%B", ref);
  assert.match(message, /^rmd-id holder branch=task-files-landing /m);
  const tree = publicCheckout.origin.git("rev-parse", `${ref}^{tree}`);
  const cwd = ["-C", publicCheckout.clone.dir];
  assert.deepEqual(calls.map(argv => argv[2] === "commit-tree" ? argv.slice(0, -1) : argv), [
    [...cwd, "ls-remote", "origin", "refs/rmd-id/*"],
    [...cwd, "hash-object", "-t", "tree", "/dev/null"],
    [...cwd, "commit-tree", tree, "-m"],
    [...cwd, "push", "origin", `${anchor}:${ref}`],
    [...cwd, "ls-remote", "origin", ref],
  ]);
});

test("W1-T15157 criterion 4: the held ops rebuild passes the reserved rule against public refs", async t => {
  const { publicCheckout, opsCheckout, host } = fixture(t);
  publicCheckout.origin.git("update-ref", reservationRef("W1-T1"), publicCheckout.origin.git("rev-parse", "main"));
  let records: { id: string; verified: false }[] = [];
  const ops = host();
  const prUrl = `https://github.com/${OWNER}/${OPS}/pull/17`;
  const result = await planRoundExhaustedRemedy({
    prNumber: 17, prUrl, headSha: "4".repeat(40), isPlanFiling: true, unmetCriteria: [],
    planFiles: ["plan/tasks.d/W1-T15099-plan-filing.yaml"],
  }, { redChecks: ["ops-gate"], violations: [], refusal: "fixture refusal" }, [], {
    ...ops,
    readPrFiles: async () => [],
    closePr: async () => {},
    landTaskFiles: async (files, target) => {
      assert.equal(target.checkoutDir, opsCheckout.clone.dir);
      assert.equal(files.length, 1);
      records = (parse(files[0]!.content) as { id: string }[]).map(({ id }) => ({ id, verified: false }));
      return { prUrl: `https://github.com/${OWNER}/${OPS}/pull/18` };
    },
  }, { runId: "reservation-fixture", ledgerTaskId: "PR-17", nowIso: "2026-02-04T00:00:00Z", append: () => {} });
  assert.equal(result.error, undefined, result.reason);
  assert.deepEqual(records.map(record => record.id), [result.heldTaskId]);

  // OpsGate::PublicRepo#reserved_ids and OpsGate.check_reserved, over the actual refs and the new record.
  const reservedIds = (listing: string) => new Set(listing.split("\n").flatMap(line => {
    const ref = line.split("\t")[1];
    return ref === undefined ? [] : [ref.replace(/^refs\/rmd-id\//, "")];
  }));
  const reservedFindings = (ids: Set<string>) => records.filter(record => record.id && !record.verified && !ids.has(record.id));
  assert.deepEqual(reservedFindings(reservedIds(publicCheckout.origin.git("ls-remote", ".", "refs/rmd-id/*"))), []);
  assert.deepEqual(reservedFindings(reservedIds(opsCheckout.origin.git("ls-remote", ".", "refs/rmd-id/*"))), records);
});

test("W1-T15157: an ops landing refusal releases its held id from the public reservation repository", async t => {
  const { publicCheckout, opsCheckout, host, gitCalls } = fixture(t);
  const ops = host(OPS, () => ({ ok: false, failures: [{ check: "proof-discrimination", firstLine: "fixture refusal" }], unreadable: [] }));
  const id = await ops.reserveTaskId(ops.planFilingTarget!);
  const relPath = `plan/tasks.d/${id}-held-follow-up.yaml`;
  const result = await withLiveWritesAllowed(() => ops.landTaskFiles!([{
    relPath,
    newFile: true,
    content: `- id: ${id}\n  title: Held follow-up\n  repo: ${OPS}\n`,
    claim: "fixture claim",
    proof: "grep: fixture claim in src/x.ts",
  }], ops.planFilingTarget!));

  assert.equal(result.refused?.[0]?.reservationReleased, true, JSON.stringify(result.refused));
  const ref = reservationRef(id);
  assert.ok(gitCalls.some(args => args[0] === "-C" && args[1] === publicCheckout.clone.dir && args.includes("push") && args.includes(`:${ref}`)),
    "the lease-protected release push runs in the public checkout");
  assert.equal(gitCalls.some(args => args[0] === "-C" && args[1] === opsCheckout.clone.dir && args.includes(ref)), false,
    "the ops checkout is never asked to read or release the reservation");
  assert.equal(publicCheckout.origin.git("ls-remote", ".", ref), "", "the public reservation was released");
  assert.equal(opsCheckout.origin.git("ls-remote", ".", reservationRef(id)), "", "the ops origin was never used for the reservation");
});
