import assert from "node:assert/strict";
import { test } from "node:test";
import { realDecisionSummarizer, realFeedbackExpander } from "#src/lib/feedback.js";
import { realRecommendationWriter } from "#src/lib/inbox-recommendation.js";
import { realThreadDecider, type ThreadDecisionContext } from "#src/lib/inbox-responder.js";
import type { Mount } from "#src/lib/mounts.js";
import type { WorkerResult } from "#src/lib/worker.js";

const mount: Mount = { model: "haiku", effort: "medium", maxTurns: 2, contextBudget: 1000 };
const input = "Review the latest decision.";
const thread: ThreadDecisionContext = {
  item: {
    proposalId: "ruling:latest",
    state: "ready",
    summary: input,
    plain: {
      headline: "The latest decision",
      whatHappened: "The evidence changed.",
      whatWeNeed: input,
      ifNothingHappens: "The item stays open.",
      options: [],
      source: "template",
    },
  },
  messages: [],
  replyText: input,
};

function readerOptions(text: string) {
  return {
    mount,
    cwd: "/unused",
    settingsFile: "/unused/settings.json",
    spawn: async (): Promise<WorkerResult> => ({
      sessionId: "model-answer",
      costUsd: 0,
      numTurns: 1,
      text,
      blocks: [text],
      stderr: "",
      subtype: "success",
      isError: false,
      apiError: false,
      permissionDenials: [],
      childEnvKeys: [],
      model: mount.model,
      effort: mount.effort,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      modelUsage: {},
      compactionEvents: [],
      qualitySuspect: false,
    }),
  };
}

const explanation = 'The model quoted "}" and a backslash \\.';
const readers = [
  {
    name: "feedback decision summary",
    read: (text: string) => realDecisionSummarizer(readerOptions(text))({ context: input }),
    answer: {
      headline: "Review the decision",
      what_happened: explanation,
      decision: input,
      options: [
        { label: "Review", consequence: "The decision gets a second look." },
        { label: "Keep", consequence: "The decision stands." },
      ],
    },
  },
  {
    name: "feedback expansion",
    read: (text: string) => realFeedbackExpander(readerOptions(text))({ draft: input, fewShot: [] }),
    answer: { claim: "The decision needs review.", evidence: explanation, recon: [], falsifying_check: "Confirm it was reviewed." },
  },
  {
    name: "inbox thread decision",
    read: (text: string) => realThreadDecider(readerOptions(text))(thread),
    answer: { action: "question", reply: "What should I review?", note: explanation },
  },
  {
    name: "inbox recommendation",
    read: (text: string) => realRecommendationWriter(readerOptions(text))({ context: input }),
    answer: { action: "keep", why: explanation, evidence: [], obsolete: false },
  },
];

test("W1-T15024 criterion 1: readers parse a fenced answer followed by a note with braces", async (t) => {
  for (const { name, read, answer } of readers) {
    await t.test(name, async () => {
      const text = `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\nNote: {example only}`;
      assert.deepEqual(await read(text), answer);
    });
  }
});

test("readers prefer the first object naming their required key", async (t) => {
  for (const { name, read, answer } of readers) {
    await t.test(name, async () => {
      const text = [
        '{"detail":"context"}',
        JSON.stringify(answer),
        JSON.stringify({ ...answer, detail: "later" }),
      ].join("\n");
      assert.deepEqual(await read(text), answer);
      assert.deepEqual(await read('{"detail":"first"} {"detail":"second"}'), { detail: "first" });
    });
  }
});

test("W1-T15024 criterion 3: readers preserve single-object and no-object answers", async (t) => {
  for (const { name, read, answer } of readers) {
    await t.test(name, async () => {
      assert.deepEqual(await read(JSON.stringify(answer)), answer);
      assert.deepEqual(await read('{"detail":"missing required key"}'), { detail: "missing required key" });
      assert.equal(await read("There is no answer."), null);
      assert.equal(await read("{not JSON}"), null);
      assert.equal(await read("{"), null);
    });
  }
});
