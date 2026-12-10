/**
 * W1-T15816 — before/after screenshots the HARNESS captures for a pull request that touches a rendered surface.
 *
 * A reviewer reading a diff of a Console or site change judges markup it never sees rendered. For a repo whose config
 * declares a preview surface, the harness (never the worker) serves the base and the head checkout, captures each
 * route the diff touches at {@link VISUAL_WIDTHS}, stores the images beside the review record and hands the reviewer
 * their paths with the diff.
 *
 * EVIDENCE ONLY UNTIL MEASURED. A capture that is absent or failed is recorded `unmeasured` with its reason — never
 * as a pass, never as a clean render — and nothing here touches a verdict: the module returns prompt lines and files,
 * and the verdict mapping in review.ts reads neither. A repo that declares no preview surface gets `undefined` and
 * reviews exactly as before.
 */
import { spawn } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "./clock.js";

/** The two widths an operator reads a rendered page at: phone and laptop. Fixed so runs compare. */
export const VISUAL_WIDTHS = [390, 1440] as const;
export type VisualSide = "base" | "head";

/** One route of the preview surface, and the repo paths whose change can alter how it renders. */
export interface PreviewRoute {
  route: string;
  /** Path prefixes (a trailing `/` names a directory) or exact repo paths; a `*` suffix is a prefix match. */
  paths: string[];
}

/** A repo's declared preview surface: how to serve a checkout, where it listens, and its routes. */
export interface PreviewSurface {
  /** argv that serves the checkout it runs in; never a shell string. */
  command: string[];
  /** Origin the served checkout answers on, e.g. `http://127.0.0.1:4173`. */
  url: string;
  routes: PreviewRoute[];
  /** How long to wait for the served checkout to answer. */
  startTimeoutMs?: number;
}

export type CaptureOutcome = { measured: true; file: string } | { measured: false; reason: string };

export interface VisualCapture {
  route: string;
  side: VisualSide;
  width: number;
  outcome: CaptureOutcome;
}

export interface VisualEvidence {
  /** Where the images sit, beside the review record. */
  dir: string;
  captures: VisualCapture[];
}

/** What a capturer is asked for: every route at every width, on one side's checkout. */
export interface CaptureRequest {
  side: VisualSide;
  checkoutDir: string;
  surface: PreviewSurface;
  routes: string[];
  widths: readonly number[];
  outDir: string;
}

/** Captures one side. May return a subset or throw; {@link collectVisualEvidence} marks anything missing unmeasured. */
export type SideCapturer = (request: CaptureRequest) => Promise<VisualCapture[]>;

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0);

/** The preview surface a repo's config declares, or undefined when it declares none or a malformed one. A malformed
 *  declaration is not a surface: the repo reviews as it did before rather than half-capturing. */
export function declaredPreviewSurface(config: unknown): PreviewSurface | undefined {
  const raw = (config as { previewSurface?: unknown } | null | undefined)?.previewSurface as Record<string, unknown> | undefined;
  if (raw === null || typeof raw !== "object") return undefined;
  const { command, url, routes, startTimeoutMs } = raw;
  if (!isStringList(command) || typeof url !== "string" || !/^https?:\/\/[^\s/]+\/?$/.test(url) || !Array.isArray(routes)) return undefined;
  const parsed: PreviewRoute[] = [];
  for (const r of routes as Array<Record<string, unknown> | null>) {
    if (r === null || typeof r !== "object" || typeof r.route !== "string" || !r.route.startsWith("/") || !isStringList(r.paths)) return undefined;
    parsed.push({ route: r.route, paths: r.paths });
  }
  if (parsed.length === 0) return undefined;
  return {
    command, url: url.replace(/\/$/, ""), routes: parsed,
    ...(typeof startTimeoutMs === "number" && startTimeoutMs > 0 ? { startTimeoutMs } : {}),
  };
}

const pathTouches = (pattern: string, path: string): boolean =>
  pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : pattern.endsWith("/") ? path.startsWith(pattern) : path === pattern;

/** The routes a diff can alter: those with a declared path among the changed paths, in declaration order. */
export function touchedRoutes(surface: PreviewSurface, changedPaths: readonly string[]): string[] {
  return surface.routes.filter((r) => r.paths.some((p) => changedPaths.some((c) => pathTouches(p, c)))).map((r) => r.route);
}

const fileName = (side: VisualSide, route: string, width: number): string =>
  `${side}-${route.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "root"}-${width}.png`;

/** Why a reported image file is not a measurement: missing, empty or unreadable; undefined when it holds bytes. */
const imageProblem = (file: string): string | undefined => {
  try {
    return statSync(file).size > 0 ? undefined : "the capture reported a file that is missing or empty";
  } catch (error) {
    // A stat that fails is a capture that cannot be shown: the code is carried into the unmeasured reason.
    return `the capture reported a file that is missing or empty (${(error as NodeJS.ErrnoException).code ?? "unreadable"})`;
  }
};

/** Capture base and head for every route the diff touches. Undefined — and no capture attempted — when `config`
 *  declares no preview surface or the diff touches none of its routes. Never throws: a failure is an unmeasured row. */
export async function collectVisualEvidence(args: {
  config: unknown;
  changedPaths: readonly string[];
  headCheckoutDir?: string;
  baseCheckoutDir?: string;
  outDir: string;
  capture?: SideCapturer;
}): Promise<VisualEvidence | undefined> {
  const surface = declaredPreviewSurface(args.config);
  if (surface === undefined) return undefined;
  const routes = touchedRoutes(surface, args.changedPaths);
  if (routes.length === 0) return undefined;
  const capture = args.capture ?? playwrightCaptureSide;
  const captures: VisualCapture[] = [];
  const sides: Array<[VisualSide, string | undefined]> = [["base", args.baseCheckoutDir], ["head", args.headCheckoutDir]];
  for (const [side, checkoutDir] of sides) {
    const unmeasured = (route: string, width: number, reason: string): VisualCapture =>
      ({ route, side, width, outcome: { measured: false, reason } });
    let got: VisualCapture[] = [];
    let failure = checkoutDir === undefined ? `no ${side} checkout was provided` : undefined;
    if (checkoutDir !== undefined) {
      try {
        mkdirSync(args.outDir, { recursive: true });
        got = await capture({ side, checkoutDir, surface, routes, widths: VISUAL_WIDTHS, outDir: args.outDir });
      } catch (error) {
        // The capturer's failure is carried into every unmeasured row for this side, never swallowed.
        failure = `capture failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    for (const route of routes) {
      for (const width of VISUAL_WIDTHS) {
        const row = got.find((c) => c.side === side && c.route === route && c.width === width);
        if (row?.outcome.measured === true) {
          const problem = imageProblem(row.outcome.file);
          captures.push(problem === undefined ? row : unmeasured(route, width, problem));
        } else {
          const reason = row?.outcome.measured === false ? row.outcome.reason : (failure ?? "the capturer returned no capture for this route and width");
          captures.push(unmeasured(route, width, reason));
        }
      }
    }
  }
  return { dir: args.outDir, captures };
}

/** The reviewer-prompt section for a collected set. Empty for undefined, so a repo without a surface renders the
 *  prompt it always did. An unmeasured row names its reason and says nothing about how the page looks. */
export function visualEvidenceLines(evidence: VisualEvidence | undefined): string[] {
  if (evidence === undefined) return [];
  const measured = evidence.captures.filter((c) => c.outcome.measured).length;
  return [
    "",
    `RENDERED EVIDENCE (harness-captured screenshots, base vs head, widths ${VISUAL_WIDTHS.join(" and ")}; ${measured}/${evidence.captures.length} measured):`,
    "A screenshot is evidence to weigh beside the diff, never a verdict by itself. An UNMEASURED row means no image was",
    "taken: it says nothing about the render and is neither a pass nor a failure, so judge the criterion without it.",
    ...evidence.captures.map((c) => `  ${c.side} ${c.route} @${c.width}: ${c.outcome.measured ? c.outcome.file : `UNMEASURED (${c.outcome.reason})`}`),
  ];
}

async function waitForServer(url: string, timeoutMs: number, stop: AbortSignal): Promise<void> {
  const deadline = systemClock.now() + timeoutMs;
  for (;;) {
    stop.throwIfAborted();
    try {
      await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return;
    } catch (error) {
      if (systemClock.now() >= deadline) throw new Error(`the preview did not answer ${url} within ${timeoutMs} ms: ${error instanceof Error ? error.message : String(error)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/** The slice of a Playwright page the capturer drives. */
export interface CapturePage {
  goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<unknown>;
  screenshot(options: { path: string; fullPage: boolean }): Promise<unknown>;
  close(): Promise<void>;
}

/** The slice of a Playwright browser the capturer drives. */
export interface CaptureBrowser {
  newPage(options: { viewport: { width: number; height: number } }): Promise<CapturePage>;
  close(): Promise<void>;
}

/** Starts a browser; the default is Playwright's Chromium. */
export type BrowserLauncher = () => Promise<CaptureBrowser>;

const launchChromium: BrowserLauncher = async () => (await import("playwright")).chromium.launch({ args: ["--no-sandbox"] });

/** Screenshot every route at every width in one browser. A page that fails is an unmeasured row, never a throw, and
 *  every page is closed. */
export async function captureRoutes(browser: CaptureBrowser, request: CaptureRequest): Promise<VisualCapture[]> {
  const out: VisualCapture[] = [];
  for (const route of request.routes) {
    for (const width of request.widths) {
      const target = join(request.outDir, fileName(request.side, route, width));
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      try {
        await page.goto(request.surface.url + route, { waitUntil: "load", timeout: 30_000 });
        await page.screenshot({ path: target, fullPage: true });
        out.push({ route, side: request.side, width, outcome: { measured: true, file: target } });
      } catch (error) {
        out.push({ route, side: request.side, width, outcome: { measured: false, reason: `screenshot failed: ${error instanceof Error ? error.message : String(error)}` } });
      } finally {
        await page.close();
      }
    }
  }
  return out;
}

/** Serve the checkout with the declared argv, capture it with `launch`'s browser, and always stop the server and the
 *  browser. Every failure throws, and the caller records it as unmeasured. */
export function makeCapturer(launch: BrowserLauncher = launchChromium): SideCapturer {
  return (request) => serveAndCapture(request, launch);
}

/** The production capturer: Playwright's Chromium over the declared preview. */
export const playwrightCaptureSide: SideCapturer = makeCapturer();

async function serveAndCapture(request: CaptureRequest, launch: BrowserLauncher): Promise<VisualCapture[]> {
  const [file, ...argv] = request.surface.command;
  const server = spawn(file!, argv, { cwd: request.checkoutDir, stdio: "ignore" });
  // Both promises resolve to an Error (never reject), so the loser of the race can never be an unhandled rejection.
  const died = new Promise<Error>((resolve) => {
    server.once("error", (e) => resolve(new Error(`the preview command could not start: ${e.message}`)));
    server.once("exit", (code) => resolve(new Error(`the preview command exited early with ${code}`)));
  });
  const stopWaiting = new AbortController();
  try {
    const ready = waitForServer(request.surface.url, request.surface.startTimeoutMs ?? 60_000, stopWaiting.signal)
      .then((): Error | undefined => undefined, (error: Error) => error);
    const notReady = await Promise.race([ready, died]);
    if (notReady !== undefined) throw notReady;
    const browser = await launch();
    try {
      return await captureRoutes(browser, request);
    } finally {
      await browser.close();
    }
  } finally {
    stopWaiting.abort();
    server.kill("SIGTERM");
  }
}
