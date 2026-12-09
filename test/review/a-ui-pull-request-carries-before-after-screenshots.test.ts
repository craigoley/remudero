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
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server, type Socket } from "node:net";
import { validateConfigShape, ConfigShapeError } from "#src/lib/config-schema.js";
import {
  captureRoutes, declaredPreviewSurface, makeCapturer, playwrightCaptureSide, visualEvidenceLines, VISUAL_WIDTHS,
  type CaptureBrowser, type CapturePage, type CaptureRequest, type SideCapturer,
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

test("W1-T15816: a config declaring a preview surface passes the production shape check and reaches the capture", async () => {
  const base = { claudeBin: "/usr/bin/claude", root: "/tmp/root" };
  const loaded = validateConfigShape({ ...base, ...CONFIG }, "config.json");
  assert.deepEqual(declaredPreviewSurface(loaded)?.routes.map((r) => r.route), ["/", "/console", "/about"]);
  const { dir, done } = scratch();
  try {
    const evidence = await reviewVisualEvidence({
      diff: diffOf("site/about.html"), config: loaded, outDir: join(dir, "shots"),
      headCheckoutDir: "/checkouts/head", baseCheckoutDir: "/checkouts/base", capture: writingCapturer([]),
    });
    assert.deepEqual([...new Set(evidence?.captures.map((c) => c.route))], ["/about"]);
  } finally {
    done();
  }
  const refused = (previewSurface: unknown): string[] => {
    try {
      validateConfigShape({ ...base, previewSurface }, "config.json");
    } catch (error) {
      assert.ok(error instanceof ConfigShapeError);
      return error.issues.map((i) => i.path);
    }
    return [];
  };
  assert.deepEqual(refused({ ...CONFIG.previewSurface, extra: 1 }), ["previewSurface.extra"]);
  assert.deepEqual(refused({ ...CONFIG.previewSurface, url: "not a url" }), ["previewSurface.url"]);
  assert.deepEqual(refused({ ...CONFIG.previewSurface, command: [] }), ["previewSurface.command"]);
  assert.deepEqual(refused({ ...CONFIG.previewSurface, routes: [{ route: "no-slash", paths: ["a"] }] }), ["previewSurface.routes[0].route"]);
  assert.deepEqual(refused({ ...CONFIG.previewSurface, routes: [] }), ["previewSurface.routes"]);
  assert.deepEqual(refused("yes"), ["previewSurface"]);
});

const SURFACE = declaredPreviewSurface(CONFIG)!;

/** A browser double that records each call, writes a real image on screenshot, and fails a goto naming `failOn`. */
function fakeBrowser(log: string[], failOn?: string): CaptureBrowser {
  return {
    async newPage({ viewport }) {
      const page: CapturePage = {
        async goto(url) {
          log.push(`goto ${url} @${viewport.width}x${viewport.height}`);
          if (failOn !== undefined && url.endsWith(failOn)) throw new Error("boom");
        },
        async screenshot({ path, fullPage }) {
          log.push(`screenshot fullPage=${fullPage}`);
          writeFileSync(path, "png-bytes");
        },
        async close() {
          log.push("page.close");
        },
      };
      return page;
    },
    async close() {
      log.push("browser.close");
    },
  };
}

/** A real loopback server standing in for a served preview, and a second one that accepts connections but never
 *  answers. The silent one cannot be a freed port: a port closed here can be taken by any other process before the
 *  test connects, and then something answers. */
async function loopback(): Promise<{ url: string; deadUrl: string; stop: () => Promise<void> }> {
  const listen = (server: Server): Promise<number> =>
    new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  const live = createServer((_req, res) => res.end("ok"));
  const sockets = new Set<Socket>();
  // A raw TCP listener: it accepts every connection and never writes a byte, so a request to it neither fails fast
  // nor answers — it hangs until the caller's own timeout, which is what an unanswering preview looks like.
  const silent = createTcpServer((socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  });
  const [livePort, silentPort] = [await listen(live), await listen(silent)];
  const close = (server: Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));
  return {
    url: `http://127.0.0.1:${livePort}`, deadUrl: `http://127.0.0.1:${silentPort}`,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all([close(live), close(silent)]);
    },
  };
}

const IDLE_PREVIEW = [process.execPath, "-e", "setInterval(() => {}, 1000)"];

function requestFor(dir: string, surface = SURFACE, routes = ["/console"]): CaptureRequest {
  return { side: "head", checkoutDir: dir, surface, routes, widths: VISUAL_WIDTHS, outDir: dir };
}

test("W1-T15816: captureRoutes screenshots each route and width and records a failing page as unmeasured", async () => {
  const { dir, done } = scratch();
  try {
    const log: string[] = [];
    const rows = await captureRoutes(fakeBrowser(log, "/about"), requestFor(dir, SURFACE, ["/console", "/about"]));
    assert.deepEqual(rows.map((r) => `${r.route}@${r.width}:${r.outcome.measured}`),
      ["/console@390:true", "/console@1440:true", "/about@390:false", "/about@1440:false"]);
    for (const r of rows.slice(0, 2)) assert.ok(r.outcome.measured && existsSync(r.outcome.file));
    for (const r of rows.slice(2)) assert.ok(!r.outcome.measured && r.outcome.reason === "screenshot failed: boom");
    assert.ok(log.includes("goto http://127.0.0.1:4173/console @390x900"));
    assert.ok(log.includes("goto http://127.0.0.1:4173/console @1440x900"));
    assert.equal(log.filter((l) => l === "screenshot fullPage=true").length, 2, "only the pages that loaded were shot");
    assert.equal(log.filter((l) => l === "page.close").length, 4, "every page is closed, failed or not");
  } finally {
    done();
  }
});

test("W1-T15816: a capturer serves the preview, captures it and always closes the browser", async () => {
  const { dir, done } = scratch();
  const server = await loopback();
  try {
    const surface = { ...SURFACE, command: IDLE_PREVIEW, url: server.url };
    const log: string[] = [];
    const rows = await makeCapturer(async () => fakeBrowser(log))(requestFor(dir, surface));
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.outcome.measured));
    assert.deepEqual(log.slice(-1), ["browser.close"]);
    // A launch that fails rejects with its own message; the served process is still stopped, so this test can end.
    await assert.rejects(
      makeCapturer(async () => { throw new Error("no chromium here"); })(requestFor(dir, surface)),
      /no chromium here/,
    );
    // A browser that fails inside a capture still closes.
    const closing: string[] = [];
    const broken: CaptureBrowser = { ...fakeBrowser(closing), newPage: async () => { throw new Error("page refused"); } };
    await assert.rejects(makeCapturer(async () => broken)(requestFor(dir, surface)), /page refused/);
    assert.deepEqual(closing, ["browser.close"]);
  } finally {
    await server.stop();
    done();
  }
});

test("W1-T15816: a preview that exits early or never answers rejects before any browser starts", async () => {
  const { dir, done } = scratch();
  const server = await loopback();
  try {
    let launched = false;
    const launch = async (): Promise<CaptureBrowser> => {
      launched = true;
      return fakeBrowser([]);
    };
    await assert.rejects(
      makeCapturer(launch)(requestFor(dir, { ...SURFACE, command: [process.execPath, "-e", "0"], url: server.deadUrl })),
      /exited early/,
    );
    await assert.rejects(
      makeCapturer(launch)(requestFor(dir, { ...SURFACE, command: IDLE_PREVIEW, url: server.deadUrl, startTimeoutMs: 300 })),
      /did not answer/,
    );
    assert.equal(launched, false);
  } finally {
    await server.stop();
    done();
  }
});

test("W1-T15816: the real chromium capturer returns images or a named failure for a served preview", { timeout: 120_000 }, async () => {
  const { dir, done } = scratch();
  const server = await loopback();
  try {
    const surface = { ...SURFACE, command: IDLE_PREVIEW, url: server.url };
    const outcome = await playwrightCaptureSide(requestFor(dir, surface)).then((rows) => rows, (error: Error) => error);
    if (outcome instanceof Error) {
      assert.ok(outcome.message.length > 0, "a host without a browser rejects with a reason the caller records");
    } else {
      assert.equal(outcome.length, 2);
      for (const row of outcome) {
        if (row.outcome.measured) assert.ok(existsSync(row.outcome.file));
        else assert.ok(row.outcome.reason.length > 0);
      }
    }
  } finally {
    await server.stop();
    done();
  }
});
