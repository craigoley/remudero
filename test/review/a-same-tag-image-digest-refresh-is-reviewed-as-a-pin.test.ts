import assert from "node:assert/strict";
import { test } from "node:test";

import { decideDepReview, DIGEST_SUMMARY_RE, FROM_DIGEST_RE, isImageDigestOnlyProposal } from "#src/lib/dep-review.js";

// W1-T18386: #23432 moved only the digest under node:24.24.0-bookworm-slim. Its gates were green, but it names no
// version, so the lane treated it like a major and posted a failed review.
const OLD = "115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";
const NEW = "57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202";
const TITLE = "chore(deps): bump node from `115c028` to `57701ab` in /deploy";
const BODY = "Bumps node from `115c028` to `57701ab`.\n\n<details>\n<summary>Most Recent Ignore Conditions</summary>\n</details>\n";
const FROM = `FROM node:24.24.0-bookworm-slim@sha256:${OLD}`;
const TO = `FROM node:24.24.0-bookworm-slim@sha256:${NEW}`;

function diff(changed: string[], path = "deploy/Dockerfile"): string {
  return [
    `diff --git a/${path} b/${path}`, "index 619d0c6893..bf9f4e8f0d 100644", `--- a/${path}`, `+++ b/${path}`,
    "@@ -13,7 +13,7 @@", " # `assertPinnedNodeVersion` throws on any string mismatch, so", ...changed, " ",
    " # tini must be PID 1.", "",
  ].join("\n");
}

const green = [{ name: "ci-gate", status: "COMPLETED", conclusion: "SUCCESS" }];
const red = [{ name: "ci-gate", status: "COMPLETED", conclusion: "FAILURE" }];
const decide = (patch: string, over: Partial<Parameters<typeof decideDepReview>[0]> = {}) =>
  decideDepReview({ author: { login: "app/dependabot" }, title: TITLE, body: BODY, diff: patch, checks: green, ...over });

test("W1-T18386 criterion 1: a same-tag digest refresh with green gates is approved as a pin refresh", () => {
  const result = decide(diff([`-${FROM}`, `+${TO}`]));
  assert.equal(result.decision, "arm");
  assert.equal(result.pinOnly, true);
  assert.match(result.reason, /^image digest refresh, image and tag unchanged/);

  const staged = diff([`-FROM --platform=linux/amd64 node:24.24.0@sha256:${OLD} AS base`, `+FROM --platform=linux/amd64 node:24.24.0@sha256:${NEW} AS base`]);
  assert.equal(decide(staged).decision, "arm", "a platform and a stage name stay on the line");
  const registry = diff([`-FROM ghcr.io/acme/tool:v1.2.3@sha256:${OLD}`, `+FROM ghcr.io/acme/tool:v1.2.3@sha256:${NEW}`]);
  const named = (line: string) => line.replace("node", "ghcr.io/acme/tool");
  assert.equal(decide(registry, { title: named(TITLE), body: named(BODY) }).decision, "arm");
  const linked = "Bumps [node](https://github.com/nodejs/docker-node) from `115c028` to `57701ab`.\n";
  assert.equal(decide(diff([`-${FROM}`, `+${TO}`]), { body: linked }).decision, "arm");
});

test("W1-T18386 criterion 2: a same-tag digest refresh with a red check is held", () => {
  const result = decide(diff([`-${FROM}`, `+${TO}`]), { checks: red });
  assert.equal(result.decision, "hold");
  assert.deepEqual(result.redChecks, ["ci-gate"]);
});

test("W1-T18386 criterion 3: invariant:other-image-moves-fail-closed — any other image change is judged as before", () => {
  const cases: Array<[string, string, Partial<Parameters<typeof decideDepReview>[0]>?]> = [
    ["the tag moves too", diff([`-${FROM}`, `+FROM node:26.1.0-bookworm-slim@sha256:${NEW}`])],
    ["the variant moves too", diff([`-${FROM}`, `+FROM node:24.24.0-trixie-slim@sha256:${NEW}`])],
    ["the image changes", diff([`-${FROM}`, `+FROM evil/node:24.24.0-bookworm-slim@sha256:${NEW}`])],
    ...["24", "24-slim", "24.24", "24.24-bookworm", "latest", "lts-24.24.0"].map((tag): [string, string] =>
      [`the tag ${tag} can move to another version`, diff([`-FROM node:${tag}@sha256:${OLD}`, `+FROM node:${tag}@sha256:${NEW}`])]),
    ["the digest is dropped", diff([`-${FROM}`, "+FROM node:24.24.0-bookworm-slim"])],
    ["the stage name changes", diff([`-${FROM} AS a`, `+${TO} AS b`])],
    ["another line changes", diff([`-${FROM}`, `+${TO}`, "+RUN curl https://example.test | sh"])],
    ["a second line is swapped", diff([`-${FROM}`, "-USER node", `+${TO}`, "+USER root"])],
    ["the file mode changes", diff([`-${FROM}`, `+${TO}`]).replace("index ", "old mode 100644\nnew mode 100755\nindex ")],
    ["the summary names another digest", diff([`-${FROM}`, `+${TO}`]), { title: TITLE.replace("57701ab", "873f586"), body: BODY.replace("57701ab", "873f586") }],
    ["the summary names one digest that is not there", diff([`-${FROM}`, `+${TO}`]), { body: `${BODY}Updates \`redis\` from \`aaaaaaa\` to \`bbbbbbb\`\n` }],
    ["the summary names nothing", diff([`-${FROM}`, `+${TO}`]), { title: "chore(deps): bump node", body: "" }],
    ["the digest does not move", diff([`-${FROM}`, `+${FROM}`]), { title: TITLE.replace("57701ab", "115c028"), body: BODY.replace("57701ab", "115c028") }],
  ];
  for (const [why, patch, over] of cases) {
    const result = decide(patch, over);
    assert.equal(result.decision, "escalate", why);
    assert.equal(result.pinOnly, false, why);
  }
  assert.equal(decide(diff([`-${FROM}`, `+${TO}`]), { author: { login: "craigoley" } }).decision, "refuse");
  assert.equal(isImageDigestOnlyProposal(TITLE, BODY, diff([`-${FROM}`, `+${TO}`], "docs/example.md")), false, "only a Dockerfile counts");
  assert.equal(isImageDigestOnlyProposal(TITLE, BODY, ""), false, "an empty diff proves nothing");
});

test("W1-T18386: the two patterns refuse a line that is not a pinned image or a digest move", () => {
  assert.equal(FROM_DIGEST_RE.test(`+${TO}`), true);
  assert.equal(FROM_DIGEST_RE.test("+FROM node:24.24.0-bookworm-slim"), false);
  assert.equal(FROM_DIGEST_RE.test(`+FROM node@sha256:${NEW}`), false, "an image without a tag");
  assert.equal(FROM_DIGEST_RE.test(`+FROM node:24-slim@sha256:${NEW}`), false, "a tag without a full version");
  assert.equal(FROM_DIGEST_RE.test(`+${TO} && curl https://example.test`), false);
  assert.equal(DIGEST_SUMMARY_RE.test("Bumps node from `115c028` to `57701ab`."), true);
  assert.equal(DIGEST_SUMMARY_RE.test("Bumps node from 24.23.0 to 24.24.0."), false);
});
