// W1-T16839: the plan destination landing pass moves its checkout to the fetched origin/main when the checkout is on
// main, has no change to a tracked file and is a fast-forward, so a queued record already on main is acknowledged in
// that same pass. A checkout in any other state is left exactly as it was, with the reason on the pass's row. Git is
// real, with bare origins; the switch is read the way production reads it (HOME names a fixture config); only `gh`
// is a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { feedbackLandingSweepRungs, landFeedbackStatusContent, queuedFeedbackLandings } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const PRIVATE_NAME = "zz-private-plan";
const ON = { repository: `zz-private-owner/${PRIVATE_NAME}`, kinds: ["feedback"] };
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
  GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
};
const passingPreflight = () => ({ ok: true, failures: [], unreadable: [] });

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const rel = (id: string): string => `plan/feedback/${id}.yaml`;
const entry = (id: string, status: string): string =>
  `id: ${id}\nts: 2026-12-13T00:00:00.000Z\nraw: text of ${id}\nattachments: []\norigin: cli\nstatus: ${status}\n`;

function land(dir: string, id: string, text: string): void {
  mkdirSync(join(dir, "plan", "feedback"), { recursive: true });
  writeFileSync(join(dir, rel(id)), text);
  gitIn(dir, "add", rel(id));
  gitIn(dir, "commit", "-q", "-m", `feedback ${id}`);
  gitIn(dir, "push", "-q", "origin", "HEAD:main");
}

/** A fake `gh`: no open landing PR, and `pr create` answers a URL in the repository it was asked for. */
function fakeGh(): (args: string[]) => string {
  return (args) => {
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "pr" && args[1] === "create") return "https://github.com/zz-private-owner/zz-private-plan/pull/77\n";
    throw new Error(`unexpected gh call: ${JSON.stringify(args)}`);
  };
}

interface Host {
  configRoot: string;
  pub: GitRepo;
  pubWriter: GitRepo;
  writer: GitRepo;
  checkout: string;
  rows: Array<{ step: string; extra?: Record<string, unknown> }>;
  pass: () => Promise<unknown>;
  restore: () => void;
}

/** A host whose destination checkout was cloned before `writer` landed more records on the destination's main. */
function host(): Host {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w16839-`));
  const configRoot = join(home, "Remudero");
  const stateDir = join(configRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root: configRoot }));
  writeFileSync(planDestinationPath(stateDir), JSON.stringify(ON));
  const publicOrigin = gitRepo({ bare: true, branch: "main" });
  const pubWriter = gitRepo({ cloneFrom: publicOrigin.dir });
  land(pubWriter.dir, "fb-0000000000001-pub000", entry("fb-0000000000001-pub000", "proposed"));
  const pub = gitRepo({ cloneFrom: publicOrigin.dir });
  const destinationOrigin = gitRepo({ bare: true, branch: "main" });
  const writer = gitRepo({ cloneFrom: destinationOrigin.dir });
  land(writer.dir, "fb-0000000000002-dest00", entry("fb-0000000000002-dest00", "proposed"));
  const checkout = join(configRoot, "repos", PRIVATE_NAME);
  mkdirSync(join(configRoot, "repos"), { recursive: true });
  execFileSync("git", ["clone", "-q", destinationOrigin.dir, checkout], { env: GIT_ENV, stdio: "ignore" });
  gitIn(checkout, "config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  gitIn(checkout, "config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const rows: Host["rows"] = [];
  const rungs = feedbackLandingSweepRungs(pub.dir, {
    log: (step, extra) => rows.push({ step, extra }), stateRoot: configRoot, planDestinationStateDir: stateDir,
    gh: fakeGh(), planPrPreflight: passingPreflight,
  } as Parameters<typeof feedbackLandingSweepRungs>[1]);
  return {
    configRoot, pub, pubWriter, writer, checkout, rows,
    pass: () => withLiveWritesAllowed(() => rungs.perPoll()),
    restore: () => {
      process.env.HOME = oldHome;
      for (const repo of [pub, pubWriter, publicOrigin, writer, destinationOrigin]) repo.cleanup();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** A record already merged on the destination's main, queued with those same bytes: what the live queue holds. */
function queueLanded(h: Host, id: string): void {
  land(h.writer.dir, id, entry(id, "accepted"));
  assert.deepEqual(landFeedbackStatusContent(h.checkout, rel(id), entry(id, "accepted"), { stateRoot: h.configRoot }).queued, [rel(id)]);
}

const destinationRow = (h: Host) =>
  h.rows.filter((row) => row.step === "feedback.landing_sweep" && row.extra?.plan_destination === "destination").at(-1)?.extra;
const publicRow = (h: Host) =>
  h.rows.filter((row) => row.step === "feedback.landing_sweep" && row.extra?.plan_destination === undefined).at(-1)?.extra;

test("W1-T16839 criterion 1: a clean destination checkout on main follows origin/main, and its landed queue drains in that same pass", async () => {
  const h = host();
  try {
    const landed = "fb-0000000000003-landed";
    queueLanded(h, landed);
    const before = gitIn(h.checkout, "rev-parse", "HEAD");
    const main = gitIn(h.writer.dir, "rev-parse", "HEAD");
    assert.notEqual(before, main, "the fixture checkout starts behind its main, as the live one does");
    assert.equal(existsSync(join(h.checkout, rel(landed))), false);

    await h.pass();

    assert.equal(gitIn(h.checkout, "rev-parse", "HEAD"), main, "the checkout now sits at the fetched origin/main");
    assert.equal(gitIn(h.checkout, "symbolic-ref", "--short", "HEAD"), "main");
    assert.equal(readFileSync(join(h.checkout, rel(landed)), "utf8"), entry(landed, "accepted"));
    assert.deepEqual(queuedFeedbackLandings(h.configRoot), [], "the landed record left the queue in the same pass");
    const row = destinationRow(h);
    assert.equal(row?.checkout_followed_from, before);
    assert.equal(row?.checkout_followed_to, main);
    assert.equal(row?.kept_for_checkout_count, 0);
    assert.equal(row?.checkout_held_reason, undefined);

    // A checkout already at origin/main is left alone and says nothing about following.
    await h.pass();
    assert.equal(gitIn(h.checkout, "rev-parse", "HEAD"), main);
  } finally {
    h.restore();
  }
});

test("W1-T16839 criterion 2: a dirty, off-main or diverged destination checkout is never moved, and the pass says why", async () => {
  const cases: Array<{ name: string; arrange: (h: Host) => void; reason: RegExp; check?: (h: Host) => void }> = [
    {
      name: "dirty",
      arrange: (h) => writeFileSync(join(h.checkout, rel("fb-0000000000002-dest00")), entry("fb-0000000000002-dest00", "rejected")),
      reason: /uncommitted changes to tracked files/,
      check: (h) => assert.equal(readFileSync(join(h.checkout, rel("fb-0000000000002-dest00")), "utf8"), entry("fb-0000000000002-dest00", "rejected")),
    },
    { name: "on another branch", arrange: (h) => gitIn(h.checkout, "checkout", "-q", "-b", "operator-work"), reason: /is on operator-work, not main/ },
    { name: "detached", arrange: (h) => gitIn(h.checkout, "checkout", "-q", "--detach"), reason: /HEAD is detached/ },
    {
      name: "diverged",
      arrange: (h) => {
        writeFileSync(join(h.checkout, "local-only.txt"), "a commit origin/main does not have\n");
        gitIn(h.checkout, "add", "local-only.txt");
        gitIn(h.checkout, "commit", "-q", "-m", "local only");
      },
      reason: /not a fast-forward of origin\/main/,
    },
    {
      // An untracked file does not make the checkout dirty, but git refuses a fast-forward that would overwrite it.
      name: "untracked in the way",
      arrange: (h) => {
        mkdirSync(join(h.writer.dir, "docs"), { recursive: true });
        writeFileSync(join(h.writer.dir, "docs", "notes.md"), "main's notes\n");
        gitIn(h.writer.dir, "add", "docs/notes.md");
        gitIn(h.writer.dir, "commit", "-q", "-m", "docs: notes");
        gitIn(h.writer.dir, "push", "-q", "origin", "HEAD:main");
        mkdirSync(join(h.checkout, "docs"), { recursive: true });
        writeFileSync(join(h.checkout, "docs", "notes.md"), "an operator's own unsaved notes\n");
      },
      reason: /git refused to move the checkout/,
      check: (h) => assert.equal(readFileSync(join(h.checkout, "docs", "notes.md"), "utf8"), "an operator's own unsaved notes\n"),
    },
  ];
  for (const c of cases) {
    const h = host();
    try {
      const landed = "fb-0000000000004-held00";
      queueLanded(h, landed);
      c.arrange(h);
      const head = gitIn(h.checkout, "rev-parse", "HEAD");
      const branch = gitIn(h.checkout, "rev-parse", "--abbrev-ref", "HEAD");

      await h.pass();

      assert.equal(gitIn(h.checkout, "rev-parse", "HEAD"), head, `${c.name}: the checkout did not move`);
      assert.equal(gitIn(h.checkout, "rev-parse", "--abbrev-ref", "HEAD"), branch, `${c.name}: nor change branch`);
      c.check?.(h);
      assert.deepEqual(queuedFeedbackLandings(h.configRoot), [rel(landed)], `${c.name}: its queued record stays queued`);
      const row = destinationRow(h);
      assert.match(String(row?.checkout_held_reason), c.reason, `${c.name}: the row says why`);
      assert.equal(row?.checkout_followed_to, undefined);
      assert.equal(row?.kept_for_checkout_count, 1);
    } finally {
      h.restore();
    }
  }
});

test("W1-T16839 criterion 3: a queued record whose bytes are not on origin/main stays queued, and the public pass never moves its checkout", async () => {
  const h = host();
  try {
    const unlanded = "fb-0000000000005-unland";
    assert.deepEqual(landFeedbackStatusContent(h.checkout, rel(unlanded), entry(unlanded, "new"), { stateRoot: h.configRoot }).queued, [rel(unlanded)]);
    queueLanded(h, "fb-0000000000006-landed");
    // The public checkout is behind its own main too, with a landed record of its own queued.
    const pubQueued = "fb-0000000000007-pubq00";
    land(h.pubWriter.dir, pubQueued, entry(pubQueued, "accepted"));
    gitIn(h.pub.dir, "fetch", "-q", "origin");
    assert.deepEqual(landFeedbackStatusContent(h.pub.dir, rel(pubQueued), entry(pubQueued, "accepted"), { stateRoot: h.configRoot }).queued, [rel(pubQueued)]);
    const pubHead = gitIn(h.pub.dir, "rev-parse", "HEAD");

    await h.pass();

    assert.equal(gitIn(h.checkout, "rev-parse", "HEAD"), gitIn(h.writer.dir, "rev-parse", "HEAD"), "the destination checkout followed");
    assert.deepEqual(queuedFeedbackLandings(h.configRoot).sort(), [rel(unlanded), rel(pubQueued)].sort(),
      "the record main does not hold stays queued, and so does the public one its checkout does not hold yet");
    assert.equal(gitIn(h.pub.dir, "rev-parse", "HEAD"), pubHead, "the public checkout did not move");
    const row = publicRow(h);
    assert.equal(row?.kept_for_checkout_count, 1);
    assert.equal(row?.checkout_followed_to, undefined);
    assert.equal(row?.checkout_held_reason, undefined);
  } finally {
    h.restore();
  }
});
