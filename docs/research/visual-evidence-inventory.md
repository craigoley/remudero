# Visual evidence and Design Review inventory

Reuse map for the PR screenshot harness, the live Console audit, and the Design Review skill.

Source inspected at `716f5baecf026a634a3f56c281b90620a69385c6`.

## PR screenshot evidence

| Path | Exported symbols and current behavior | Design Review reuse |
| --- | --- | --- |
| [`src/lib/config-schema.ts`](../../src/lib/config-schema.ts) | `PREVIEW_SURFACE_FIELD` defines the optional root `previewSurface` declaration. It takes server argv, an HTTP(S) origin, routes mapped to repository paths, and an optional startup timeout in milliseconds. | Reuse the declaration for the preview command, origin, and affected routes. |
| [`src/lib/review-visual-evidence.ts`](../../src/lib/review-visual-evidence.ts) | Merged under W1-T15816 ([#21948](https://github.com/craigoley/remudero/pull/21948)). `declaredPreviewSurface` parses the declaration and `touchedRoutes` maps changed paths to routes. `collectVisualEvidence` calls a `SideCapturer` for each checkout. Its default, `playwrightCaptureSide`, serves the declared preview and uses `captureRoutes` to write full-page Chromium PNGs at `VISUAL_WIDTHS` of 390 and 1440 px. | Reuse the collector and `SideCapturer` seam for before-and-after images. |
| [`src/lib/review.ts`](../../src/lib/review.ts) and [`src/cli/commands/review.ts`](../../src/cli/commands/review.ts) | The semantic reviewer branch of `runReview` passes its diff, loaded config, and base and head checkout paths to `reviewVisualEvidence`. That wrapper derives the changed files from the diff and calls the collector. `runReview` writes captures under `.git/rmd-review-visual` in the temporary reviewer snapshot and passes the result to `buildReviewPrompt`. The prompt gives the reviewer image paths or `UNMEASURED` reasons through `visualEvidenceLines`. `judgeReview` receives no capture results. | Keep this as the harness path for reviewer evidence. The skill can reuse the captures for its report. |
| [`test/review/a-ui-pull-request-carries-before-after-screenshots.test.ts`](../../test/review/a-ui-pull-request-carries-before-after-screenshots.test.ts) | Test cases cover base and head captures for touched routes, missing preview configuration, failure reported as unmeasured, and preservation of the deterministic verdict. The file exports no production API. | Use as regression coverage for the shared capture seam. |

The config producer is `loadConfig` in [`src/lib/config.ts`](../../src/lib/config.ts), which
validates the instance `config.json` and returns the optional declaration to the review caller.
The collector skips capture when the declaration is absent or the diff touches no declared route.

## Console audit, skill registry, and retired generator

| Path | Exported symbols and current behavior | Design Review reuse |
| --- | --- | --- |
| [`scripts/console-live-review.mjs`](../../scripts/console-live-review.mjs) | The only `@axe-core/playwright` consumer in `src/` or `scripts/`. `main` reads `CONSOLE_BASE_URL` for a running Console and calls `reviewConsole`. Its default opener, `defaultOpenViewport`, runs `AxeBuilder.analyze()` and measures target size, type scale, and board composition at 390, 834, and 1440 px. It writes local JSON and screenshots and records a reason when a viewport cannot be inspected. | Use as a reference for accessibility and layout findings. Keep the standalone audit separate from PR screenshot capture. |
| [`.remudero/skills/design-review.yaml`](../../.remudero/skills/design-review.yaml) | Registry keys `tools`, `permission_profile`, and `output_contract` declare the tools, `architect-browser`, and a Design Review report with PR screenshot artifacts. The browser tools are `mcp__playwright__browser_snapshot`, `mcp__playwright__browser_navigate`, `mcp__playwright__browser_click`, `mcp__playwright__browser_take_screenshot`, and `mcp__playwright__browser_resize`. The declared list omits `browser_run_code_unsafe`. | Build on the existing registry entry. Profile resolution and enforcement still need implementation. |
| `scripts/shell-screenshot.mjs` and [`test/screenshot-artefact-retired.test.ts`](../../test/screenshot-artefact-retired.test.ts) | W1-T2259 retired the generator and its two tracked shell screenshots. The test checks that the generator, its comment-load baseline entry, live invocations, and both tracked images stay absent. There is no live export to reuse. | Keep the generator retired. |

[`loadSkillRegistry`](../../src/lib/skill.ts) reads `permission_profile` as a string. No runtime
code resolves `architect-browser` to worker settings or activates browser egress from that key.
The [per-tool approval recon](../recon/per-tool-approval.md) traces that gap. The current
[`POST /v1/skills/run` handler](../../src/lib/panel-skill-run.ts) only executes `plan` in
`clarify` mode, and the checked-in [`.mcp.json`](../../.mcp.json) has an empty `mcpServers` map.

## W3-T7 reuse recommendation

Build on `previewSurface` and `SideCapturer` and use the existing capture path for screenshot
artifacts. Use Playwright MCP accessibility-tree snapshots first for the skill's structural
review. The browser infrastructure W3-T7 owns is the dedicated MCP egress profile and its
verify-first probes. Prove that headless MCP works under the profile, that the containment
preflight still denies writes outside the checkout, and that browser egress allows only the
declared domains. Record those results in `LEARNINGS.md` before finalizing the skill design.

For the end-to-end acceptance check, run Design Review against a local dashboard build, show
the accessibility report and a screenshot artifact on a PR, and verify that attempting
`browser_run_code_unsafe` is denied. The [W3-T7 plan record](../../plan/tasks.yaml#L8544) calls
for human verification of visual findings.
