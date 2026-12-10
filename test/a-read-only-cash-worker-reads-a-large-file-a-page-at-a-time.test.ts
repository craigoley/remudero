import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OPENWEIGHT_READ_PAGE_BYTES, openWeightReadPage } from "#src/lib/openweight-file-read.js";
import { OPENWEIGHT_FUNCTIONS, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";

function dir(t: { after: (fn: () => void) => void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-cash-read-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 4,000 numbered lines, about 160 KB: past one page. */
const LARGE = Array.from({ length: 4_000 }, (_, i) => `line ${String(i + 1).padStart(5, "0")} of the decisions log\n`).join("");

test("a small file comes back whole, exactly as before", async (t) => {
  const path = join(dir(t), "LEARNINGS.md");
  writeFileSync(path, "short\nfile\n");
  assert.deepEqual(await openWeightReadPage(path, undefined, undefined), { content: "short\nfile\n" });
});

test("a large file comes back a page at a time, on whole lines, and reading on returns all of it", async (t) => {
  const path = join(dir(t), "DECISIONS.md");
  writeFileSync(path, LARGE);
  const first = await openWeightReadPage(path, undefined, undefined);
  assert.ok(Buffer.byteLength(first.content) <= OPENWEIGHT_READ_PAGE_BYTES);
  assert.ok(first.content.endsWith("\n"), "a page ends on a whole line");
  assert.equal(first.total_lines, 4_000);
  assert.ok(first.next_offset !== undefined && first.next_offset > 1);
  assert.equal(first.lines, `1-${first.next_offset! - 1}`);

  let whole = first.content;
  let next: number | undefined = first.next_offset;
  while (next !== undefined) {
    const page = await openWeightReadPage(path, String(next), undefined);
    whole += page.content;
    next = page.next_offset;
  }
  assert.equal(whole, LARGE, "the pages together are the file");
});

test("limit bounds a page by lines, a bad offset is refused, and an over-long line is cut so a read moves on", async (t) => {
  const root = dir(t);
  const path = join(root, "plan.yaml");
  writeFileSync(path, LARGE);
  assert.deepEqual(await openWeightReadPage(path, "10", "2"), {
    content: "line 00010 of the decisions log\nline 00011 of the decisions log\n", total_lines: 4_000, lines: "10-11", next_offset: 12,
  });
  assert.deepEqual(await openWeightReadPage(path, "4001", undefined), { content: "", total_lines: 4_000, lines: "none" });
  await assert.rejects(openWeightReadPage(path, "0", undefined), /offset must be a positive whole number/);
  await assert.rejects(openWeightReadPage(path, "1", "ten"), /limit must be a positive whole number/);

  const wide = join(root, "bundle.js");
  writeFileSync(wide, `${"x".repeat(OPENWEIGHT_READ_PAGE_BYTES * 2)}\nend\n`);
  const cut = await openWeightReadPage(wide, undefined, undefined);
  assert.equal(Buffer.byteLength(cut.content), OPENWEIGHT_READ_PAGE_BYTES);
  assert.equal(cut.next_offset, 2);
  assert.equal(cut.truncated_line, 1, "the page says which line it cut");
  assert.deepEqual(await openWeightReadPage(wide, "2", undefined), { content: "end\n", total_lines: 2, lines: "2-2" });
});

test("a worker that cannot write pages a large read; one that can write still reads it whole", async (t) => {
  assert.deepEqual(OPENWEIGHT_FUNCTIONS.Read?.required, ["path"]);
  assert.deepEqual(OPENWEIGHT_FUNCTIONS.Read?.optional, ["offset", "limit"]);
  const root = dir(t);
  writeFileSync(join(root, "DECISIONS.md"), LARGE);
  const readBack = async (tools: string[]): Promise<string> => {
    const requests: Array<{ messages?: unknown }> = [];
    const result = await spawnOpenWeightWorker(
      {
        cwd: root,
        workerHome: join(root, `worker-home-${tools.length}`),
        prompt: "ground the draft",
        tools,
        maxTurns: 2,
        env: { RMD_OPENWEIGHT_API_KEY: "test-only-daemon-secret" },
        fetchImpl: async (_input, init) => {
          requests.push(JSON.parse(String(init?.body)) as { messages?: unknown });
          const payload = requests.length === 1
            ? { choices: [{ message: { tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"DECISIONS.md"}' } }] } }] }
            : { choices: [{ message: { content: "grounded" } }] };
          return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
      { claudeBin: "/unused/claude", root, dailyCapUsd: 1, workerProviders: { enabled: ["openweight"], openweightEndpoint: "https://example.test/" } },
      { model: "gpt-oss-120b", effort: "low" },
    );
    assert.equal(result.isError, false);
    return JSON.stringify(requests[1]?.messages);
  };
  const readOnly = await readBack(["Read", "Grep", "Glob"]);
  assert.match(readOnly, /next_offset/);
  assert.doesNotMatch(readOnly, /line 04000/, "the last line is not in the first page");
  const writer = await readBack(["Read", "Write", "Edit"]);
  assert.doesNotMatch(writer, /next_offset/);
  assert.match(writer, /line 04000/, "a worker that can write gets the whole file");
});

test("an over-long line is cut on a whole character and the page names the line it cut", async (t) => {
  const path = join(dir(t), "generated.json");
  // Two bytes then three-byte characters: 65,534 is not a multiple of 3, so the limit lands inside one.
  writeFileSync(path, `ab${"\u20ac".repeat(OPENWEIGHT_READ_PAGE_BYTES)}\nend\n`);
  const page = await openWeightReadPage(path, undefined, undefined);
  assert.ok(!page.content.includes("\ufffd"), "no character is split into a replacement character");
  assert.equal(page.content, `ab${"\u20ac".repeat(Math.floor((OPENWEIGHT_READ_PAGE_BYTES - 2) / 3))}`);
  assert.equal(page.truncated_line, 1);
  assert.equal(page.next_offset, 2);
  assert.equal((await openWeightReadPage(path, "2", undefined)).truncated_line, undefined);
});
