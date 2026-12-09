/**
 * W1-T15816 — a Console or site pull request carries before/after screenshots the harness captures and the
 * reviewer judges as evidence. The capture is evidence only: an absent or failed one is unmeasured, and a repo with no
 * declared preview surface reviews as before.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildReviewPrompt, reviewVisualEvidence } from "#src/lib/review.js";
import {
  declaredPreviewSurface, playwrightCaptureSide, visualEvidenceLines, VISUAL_WIDTHS, type SideCapturer,
} from "#src/lib/review-visual-evidence.js";

const CONFIG = {
  previewSurface: {
    command: ["npm", "run", "preview"], url: "http://127.0.0.1:4173",
    routes: [
      { route: "/", paths: ["site/index.html"] },
      { route: "/console", paths: ["src/console/", "site/console*"] },
      { route: "/about", paths: ["site/about.html"] },
    ],
  },
};
const diffOf = (...paths: string[]): string =>
  paths.map((p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-old\n+new\n`).join("");

const promptFor = (visualEvidence?: Awaited<ReturnType<typeof reviewVisualEvidence>>): string =>
  buildReviewPrompt({
    task: { id: "W1-T15816", acceptance: [{ claim: "it renders", proof: "grep: renders in src/x.ts" }] },
    prUrl: "https://github.com/acme/repo/pull/1", owner: "acme", repo: "repo", headSha: "a".repeat(40),
    ...(visualEvidence === undefined ? {} : { visualEvidence }),
  });

function scratch(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-visual-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A capturer that writes a real, non-empty image per route and width, and records what it was asked for. */
function writingCapturer(asked: Array<{ side: string; routes: string[]; checkoutDir: string }>): SideCapturer {
  return async (req) => {
    asked.push({ side: req.side, routes: req.routes, checkoutDir: req.checkoutDir });
    return req.routes.flatMap((route) => req.widths.map((width) => {
      const file = join(req.outDir, `${req.side}-${route.replace(/\//g, "_")}-${width}.png`);
      writeFileSync(file, "png-bytes");
      return { route, side: req.side, width, outcome: { measured: true as const, file } };
    }));
  };
}

test("W1-T15816: a declared preview surface yields base and head captures for touched routes", async () => {
  const { dir, done } = scratch();
  try {
    const asked: Array<{ side: string; routes: string[]; checkoutDir: string }> = [];
    const evidence = await reviewVisualEvidence({
      diff: diffOf("src/console/board.ts", "docs/readme.md"), config: CONFIG, outDir: join(dir, "shots"),
      headCheckoutDir: "/checkouts/head", baseCheckoutDir: "/checkouts/base", capture: writingCapturer(asked),
    });
    assert.ok(evidence);
    assert.deepEqual(VISUAL_WIDTHS, [390, 1440]);
    assert.deepEqual(asked.map((a) => [a.side, a.checkoutDir, a.routes]),
      [["base", "/checkouts/base", ["/console"]], ["head", "/checkouts/head", ["/console"]]]);
    assert.deepEqual(evidence.captures.map((c) => `${c.side}@${c.width}`), ["base@390", "base@1440", "head@390", "head@1440"]);
    for (const c of evidence.captures) {
      assert.equal(c.outcome.measured, true);
      assert.ok(c.outcome.measured && existsSync(c.outcome.file));
    }
    const prompt = promptFor(evidence);
    assert.match(prompt, /RENDERED EVIDENCE .*4\/4 measured/);
    assert.match(prompt, /base \/console @390: .*base-_console-390\.png/);
    assert.match(prompt, /head \/console @1440: .*head-_console-1440\.png/);
    assert.doesNotMatch(prompt, /\/about|UNMEASURED \(/);
  } finally {
    done();
  }
});

test("W1-T15816: a failed capture is unmeasured and leaves the verdict unchanged", async () => {
  const { dir, done } = scratch();
  try {
    const failingHead: SideCapturer = async (req) => {
      if (req.side === "head") throw new Error("chromium crashed");
      return [{ route: "/console", side: "base", width: 390, outcome: { measured: true, file: join(req.outDir, "ghost.png") } }];
    };
    const evidence = await reviewVisualEvidence({
      diff: diffOf("src/console/board.ts"), config: CONFIG, outDir: join(dir, "shots"),
      headCheckoutDir: "/checkouts/head", baseCheckoutDir: "/checkouts/base", capture: failingHead,
    });
    assert.ok(evidence);
    assert.equal(evidence.captures.length, 4);
    assert.ok(evidence.captures.every((c) => !c.outcome.measured), "no capture here is a measurement");
    const reasons = evidence.captures.map((c) => (c.outcome.measured ? "" : c.outcome.reason));
    assert.match(reasons[0]!, /missing or empty/);
    assert.match(reasons[1]!, /returned no capture/);
    assert.match(reasons[2]!, /capture failed: chromium crashed/);
    const prompt = promptFor(evidence);
    assert.match(prompt, /0\/4 measured/);
    assert.match(prompt, /head \/console @390: UNMEASURED \(capture failed: chromium crashed\)/);
    assert.match(prompt, /neither a pass nor a failure/);
    // The section is the only difference: with it removed the prompt is the baseline, and the verdict contract is fixed.
    const section = visualEvidenceLines(evidence).join("\n");
    assert.equal(prompt.replace(`${section}\n`, ""), promptFor());
    // An absent base checkout is unmeasured with its own reason, not a capture of nothing.
    const noBase = await reviewVisualEvidence({
      diff: diffOf("src/console/board.ts"), config: CONFIG, outDir: join(dir, "shots"),
      headCheckoutDir: "/checkouts/head", capture: writingCapturer([]),
    });
    assert.ok(noBase!.captures.filter((c) => c.side === "base").every((c) => !c.outcome.measured && /no base checkout/.test(c.outcome.reason)));
    assert.ok(noBase!.captures.filter((c) => c.side === "head").every((c) => c.outcome.measured));
  } finally {
    done();
  }
});

test("W1-T15816: the production capturer records a preview that cannot start as unmeasured", async () => {
  const { dir, done } = scratch();
  try {
    const surface = declaredPreviewSurface({ previewSurface: { ...CONFIG.previewSurface, command: ["rmd-no-such-preview-binary"], startTimeoutMs: 1_000 } })!;
    await assert.rejects(
      playwrightCaptureSide({ side: "head", checkoutDir: dir, surface, routes: ["/console"], widths: VISUAL_WIDTHS, outDir: dir }),
      /could not start/,
    );
    const evidence = await reviewVisualEvidence({
      diff: diffOf("src/console/board.ts"),
      config: { previewSurface: { ...CONFIG.previewSurface, command: ["rmd-no-such-preview-binary"] } },
      outDir: join(dir, "shots"), headCheckoutDir: dir, baseCheckoutDir: dir,
    });
    assert.equal(evidence!.captures.length, 4);
    assert.ok(evidence!.captures.every((c) => !c.outcome.measured && /could not start/.test(c.outcome.reason)));
  } finally {
    done();
  }
});

test("W1-T15816: a repo with no preview surface reviews as before", async () => {
  const { dir, done } = scratch();
  try {
    let called = false;
    const capture: SideCapturer = async () => {
      called = true;
      return [];
    };
    for (const config of [{}, undefined, null, { previewSurface: "yes" }, { previewSurface: { command: [], url: "http://x", routes: [] } },
      { previewSurface: { ...CONFIG.previewSurface, url: "not a url" } }, { previewSurface: { ...CONFIG.previewSurface, routes: [{ route: "no-slash", paths: ["a"] }] } }]) {
      const evidence = await reviewVisualEvidence({
        diff: diffOf("src/console/board.ts"), config, outDir: join(dir, "shots"),
        headCheckoutDir: "/h", baseCheckoutDir: "/b", capture,
      });
      assert.equal(evidence, undefined);
      assert.equal(promptFor(evidence), promptFor());
    }
    // A declared surface the diff does not touch captures nothing either.
    assert.equal(await reviewVisualEvidence({
      diff: diffOf("docs/readme.md"), config: CONFIG, outDir: join(dir, "shots"), headCheckoutDir: "/h", baseCheckoutDir: "/b", capture,
    }), undefined);
    assert.equal(called, false);
    assert.doesNotMatch(promptFor(), /RENDERED EVIDENCE/);
    assert.deepEqual(visualEvidenceLines(undefined), []);
  } finally {
    done();
  }
});
