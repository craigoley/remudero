import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import {
  landingIdentity, queuedFeedbackDir, sweepFeedbackLanding, sweepFeedbackLandingAsync, type LandingRepository,
} from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// Node stops a child's output at 1 MiB unless told otherwise. On 2026-12-22 the core queue held two records of
// 1.07 and 1.08 MB; reading one back from git failed, which refused that record or failed the whole pass.

const TARGET: LandingRepository = { owner: "o", repo: "r" };
const BRANCH = landingIdentity({ family: "feedback", targetRepository: TARGET, landingOwner: "fixture" }).branch;
const LARGE = "plan/feedback/fb-large.yaml";
const SMALL = "plan/feedback/fb-small.yaml";
const LARGE_TEXT = "measured line\n".repeat(90_000);
const record = (id: string, status: string, raw = `${id} body`): string => stringify({ id, status, raw });

/** Main already holds the large record, and the queue holds its next status beside one small new record. */
function queuedUpdate(t: TestContext) {
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  const put = (dir: string, path: string, bytes: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  };
  const onMain = record("fb-large", "new", LARGE_TEXT);
  assert.ok(Buffer.byteLength(onMain) > 1024 * 1024, "positive control: the record is over Node's default limit");
  put(seed.dir, LARGE, onMain);
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "base");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  const root = gitRepo({ cloneFrom: origin.dir, scope: t }).dir;
  const stateRoot = join(root, "landing-state");
  const accepted = record("fb-large", "accepted", LARGE_TEXT);
  put(queuedFeedbackDir(stateRoot), "fb-large.yaml", accepted);
  put(queuedFeedbackDir(stateRoot), "fb-small.yaml", record("fb-small", "new"));
  const landedOf = (path: string): string[] => origin.git("ls-tree", BRANCH, "--", path).split(/[ \t]/);
  const blobOf = (bytes: string): string => { put(root, "scratch", bytes); return seed.git("hash-object", join(root, "scratch")); };
  const opts = {
    stateRoot, targetRepository: TARGET, sourceRepository: TARGET, landingOwner: "fixture",
    planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }),
    gh: (args: string[]) => (args[1] === "list" ? "[]" : "https://github.com/o/r/pull/1\n"),
  };
  return { root, opts, accepted, landedBlob: (path: string) => landedOf(path)[2], blobOf };
}

test("W1-T17995 criterion 1: the daemon's sweep lands a queued record over 1 MiB and the records beside it", async (t) => {
  const f = queuedUpdate(t);
  const { gh, ...rest } = f.opts;
  const result = await withLiveWritesAllowed(() => sweepFeedbackLandingAsync(f.root, {
    ...rest, ghAsync: async (args) => gh(args),
  }));
  assert.equal(result.landed, true, JSON.stringify(result));
  assert.deepEqual(result.refused ?? [], []);
  assert.equal(f.landedBlob(LARGE), f.blobOf(f.accepted), "the large record landed whole");
  assert.ok(f.landedBlob(SMALL));
});

test("W1-T17995 criterion 2: the one-shot sweep lands a queued record over 1 MiB too", (t) => {
  const f = queuedUpdate(t);
  const result = withLiveWritesAllowed(() => sweepFeedbackLanding(f.root, f.opts));
  assert.equal(result.landed, true, JSON.stringify(result));
  assert.deepEqual(result.refused ?? [], []);
  assert.equal(f.landedBlob(LARGE), f.blobOf(f.accepted), "the large record landed whole");
});
