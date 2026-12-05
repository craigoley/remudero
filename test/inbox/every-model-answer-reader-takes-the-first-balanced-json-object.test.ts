import assert from "node:assert/strict";
import test from "node:test";
import { realDecisionSummarizer, realFeedbackExpander } from "#src/lib/feedback.js";
import { realRecommendationWriter } from "#src/lib/inbox-recommendation.js";
import { realThreadDecider, type ThreadDecisionContext } from "#src/lib/inbox-responder.js";
import type { WorkerResult } from "#src/lib/worker.js";

function workerReply(text: string) {
  return {
    mount: { model: "haiku", effort: "low", maxTurns: 1, contextBudget: 1000 },
    cwd: "/tmp",
    settingsFile: "/tmp/settings.json",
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
      model: "haiku",
      effort: "low",
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      modelUsage: {},
      compactionEvents: [],
      qualitySuspect: false,
    }),
  };
}

const thread: ThreadDecisionContext = {
  item: {
    proposalId: "example",
    summary: "Revise the draft",
    plain: {
      headline: "Revise the draft",
      whatHappened: "The draft includes an extra note.",
      whatWeNeed: "Review the change.",
      ifNothingHappens: "The draft stays as it is.",
      options: [],
      source: "template",
    },
    state: "ready",
  },
  messages: [],
  replyText: "Please revise it.",
};

const readers = [
  {
    name: "feedback decision summary",
    read: (text: string) => realDecisionSummarizer(workerReply(text))({ context: "Review the draft." }),
    answer: {
      headline: "The draft needs a revision",
      what_happened: 'The draft includes the text "{example" and a backslash \\.',
      decision: "Review the draft.",
      options: [{ label: "Revise", consequence: "The note is removed." }, { label: "Keep", consequence: "The note stays." }],
    },
  },
  {
    name: "feedback expansion",
    read: (text: string) => realFeedbackExpander(workerReply(text))({ draft: "Review the draft.", fewShot: [] }),
    answer: { claim: "The draft includes an extra note.", evidence: "", recon: [], falsifying_check: "Check the draft." },
  },
  {
    name: "inbox responder",
    read: (text: string) => realThreadDecider(workerReply(text))(thread),
    answer: { action: "edit", reply: "I’ll revise the draft.", note: "Remove the extra note." },
  },
  {
    name: "inbox recommendation writer",
    read: (text: string) => realRecommendationWriter(workerReply(text))({ context: "Review the draft." }),
    answer: { action: "reframe", text: "Remove the extra note.", why: "It repeats the draft.", evidence: [], obsolete: false },
  },
];

for (const { name, read, answer } of readers) {
  test(`W1-T15024 criterion 1: ${name} reads fenced JSON before a note with braces`, async () => {
    assert.deepEqual(await read(`\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\nNote: {example only}`), answer);
  });

  test(`W1-T15024 criterion 3: ${name} preserves one-object and object-free answers`, async () => {
    assert.deepEqual(await read(JSON.stringify(answer)), answer);
    assert.deepEqual(await read('{"example":true}'), { example: true });
    assert.equal(await read("No JSON here."), null);
    assert.equal(await read("Note: {example only}"), null);
  });

  test(`${name} prefers the first object with its expected key and falls back to the first object`, async () => {
    const first = '{"example":true}';
    const later = '{"example":false}';
    const expected = JSON.stringify(answer);
    const revised = JSON.stringify({ ...answer, revised: true });
    assert.deepEqual(await read(`Unclosed note {\n${first}\n${expected}\n${revised}`), answer);
    assert.deepEqual(await read(`${first}\n${later}`), { example: true });
  });
}
