import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkCommitMessage } from "#src/lib/commit-message.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  fitDependabotTitle,
  overallSemverLevel,
  overHeaderLimit,
  parseDependabotBumpFacts,
  reconcileDependabotTitle,
} from "#src/lib/dep-review.js";

test("W1-T14814 a sentence-case group bump title is fitted lower-case", () => {
  const original = "chore(deps): Bump the npm-minor-and-patch group with 3 updates";
  assert.deepEqual(fitDependabotTitle(original, ""), {
    kind: "fitted",
    title: "chore(deps): bump the npm-minor-and-patch group with 3 updates",
  });
});

test("W1-T14814 a sentence-case single bump title keeps its bump facts", () => {
  const subject = "chore(deps): Bump @scope/KeepCase from 1.2.3 to 1.2.4";
  const fit = fitDependabotTitle(subject, "");
  assert.equal(fit.kind, "fitted");
  assert.equal(fit.title, "chore(deps): bump @scope/KeepCase from 1.2.3 to 1.2.4");
  assert.deepEqual(parseDependabotBumpFacts(fit.title, ""), parseDependabotBumpFacts(subject, ""));
  assert.equal(overallSemverLevel(fit.title, ""), overallSemverLevel(subject, ""));
});

test("W1-T14814 a sentence-case over-long title is lower-cased and fitted", () => {
  const group = "group".repeat(24);
  const subject = "ci(deps): Bump actions/checkout from 4.1.1 to 4.2.0 in the " + group + " group in /deploy";
  assert.equal(overHeaderLimit(subject), true);
  assert.deepEqual(fitDependabotTitle(subject, ""), {
    kind: "fitted",
    title: "ci(deps): bump actions/checkout from 4.1.1 to 4.2.0 in /deploy",
  });
});

test("W1-T14814 a sentence-case over-long action sha-pin title is lower-cased and fitted", () => {
  // The class: every bump grammar the header-max-length fitter accepts — including the
  // github-actions SHA-pin lane — must survive a sentence-case verb, not only SINGLE/GROUP bumps.
  const fromSha = "a".repeat(40), toSha = "0123456789abcdef".repeat(3).slice(0, 40);
  const body = `Bumps [actions/checkout](https://github.com/actions/checkout) from ${fromSha} to ${toSha}.`;
  for (const verb of ["Bump", "Bumps"]) {
    const subject = `chore(deps): ${verb} actions/checkout from ${fromSha} to ${toSha}`;
    assert.equal(overHeaderLimit(subject), true);
    assert.deepEqual(fitDependabotTitle(subject, body), {
      kind: "fitted",
      title: `chore(deps): bump actions/checkout to ${toSha.slice(0, 12)}`,
    }, subject);
    // Without the full pins in the body it is refused for the pin reason, not the grammar reason.
    assert.deepEqual(fitDependabotTitle(subject, ""), {
      kind: "unfittable",
      reason: "the body does not retain the action and both full SHA pins",
    }, subject);
  }
});

test("W1-T14814 the subject-case rule triggers a verb-only fit for a short bump title", () => {
  const original = "build(deps): Bump Package from 3.1.1 to 3.1.2";
  const corrected = "build(deps): bump Package from 3.1.1 to 3.1.2";
  assert.equal(checkCommitMessage(original).some(({ rule }) => rule === "subject-case"), true);
  assert.deepEqual(fitDependabotTitle(original, ""), { kind: "fitted", title: corrected });
  assert.deepEqual(checkCommitMessage(corrected), []);
  assert.deepEqual(fitDependabotTitle(corrected, ""), { kind: "fits" });
});

test("W1-T14814 a persistent subject-case prefix is refused without retitling", async () => {
  // The class: fitting only the bump verb cannot repair a title whose prefix itself
  // remains subject-case; the next pass must not issue the same PATCH again.
  const original = "Build(deps): Bump x from 1.0.0 to 1.0.1";
  assert.equal(checkCommitMessage(original).some(({ rule }) => rule === "subject-case"), true);
  assert.deepEqual(fitDependabotTitle(original, ""), {
    kind: "unfittable",
    reason: "the fitted title still violates subject-case",
  });

  const directory = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}dep-review-title-`));
  try {
    let retitles = 0;
    const events: { step: string; extra: Record<string, unknown> }[] = [];
    const request: Parameters<typeof reconcileDependabotTitle>[0] = {
      statePath: join(directory, "state.json"),
      prNumber: 14814,
      headSha: "head",
      title: original,
      body: "",
      retitle: async () => { retitles += 1; },
      log: (step, extra) => { events.push({ step, extra }); },
    };
    assert.equal(await reconcileDependabotTitle(request), "refused");
    assert.equal(await reconcileDependabotTitle(request), "refused");
    assert.equal(retitles, 0);
    assert.deepEqual(events, [{
      step: "dep-review.retitle_refused",
      extra: {
        pr_number: request.prNumber,
        head_sha: request.headSha,
        old_title: original,
        reason: "the fitted title still violates subject-case",
      },
    }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("W1-T14814 a lower-case title within the limit still fits", () => {
  // The class: every title that already passes both subject-case and header-max-length is left
  // alone — single bumps, group bumps, mixed case past the verb, a header exactly at the limit,
  // and a title that is not Dependabot's grammar at all.
  const atLimit = "chore(deps): bump lodash from 4.17.20 to 4.17.21 in /".padEnd(100, "a");
  assert.equal(atLimit.length, 100);
  assert.equal(overHeaderLimit(atLimit), false);
  for (const title of [
    "chore(deps): bump lodash from 4.17.20 to 4.17.21",
    "chore(deps): bump the npm-minor-and-patch group with 3 updates",
    "build(deps): bump @scope/KeepCase from 1.2.3 to 1.2.4",
    atLimit,
    "chore(deps): update the lockfile",
  ]) {
    assert.deepEqual(fitDependabotTitle(title, ""), { kind: "fits" }, title);
  }
  // Discrimination: the same group title with its verb sentence-cased does NOT fit unchanged.
  assert.notDeepEqual(
    fitDependabotTitle("chore(deps): Bump the npm-minor-and-patch group with 3 updates", ""),
    { kind: "fits" },
  );
});

test("W1-T14814 an unrelated sentence-case title cannot be fitted", () => {
  assert.deepEqual(fitDependabotTitle("chore(deps): Update the lockfile", ""), {
    kind: "unfittable",
    reason: "the sentence-case subject is not Dependabot's bump grammar",
  });
});
