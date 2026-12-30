import assert from "node:assert/strict";
import { test } from "node:test";
import { ENV_REGISTRY } from "#src/lib/config-schema.js";

const entry = ENV_REGISTRY.find(({ name }) => name === "RMD_MAIN_ENTRY");

test("W1-T19177 criterion 1: readBy names the serve supervisor module that reads RMD_MAIN_ENTRY", () => {
  assert.ok(entry, "RMD_MAIN_ENTRY must be registered");
  assert.ok(entry.readBy.includes("src/lib/serve-supervisor-main.ts"));
});

test("W1-T19177 criterion 4: the purpose names bin/rmd, the review verb and deploy/serve-container.sh as setters", () => {
  assert.ok(entry, "RMD_MAIN_ENTRY must be registered");
  assert.match(entry.purpose, /\bbin\/rmd\b/);
  assert.match(entry.purpose, /\bdeploy\/serve-container\.sh\b/);
  for (const verb of ["daemon", "review", "approve", "reframe", "host-alert", "live-edits", "progress-watchdog", "deploy-run"]) {
    assert.match(entry.purpose, new RegExp(`\\b${verb}\\b`), `purpose must name the ${verb} verb`);
  }
  assert.match(entry.purpose, /\bserve supervisor\b/);
});

test("W1-T19177 criterion 5: every registry entry is still unique, with a purpose and at least one reader", () => {
  const names = ENV_REGISTRY.map(({ name }) => name);
  assert.ok(names.includes("RMD_MAIN_ENTRY"), "the registry must contain the updated entry");
  assert.equal(new Set(names).size, names.length, "registry names must be unique");
  for (const { name, purpose, readBy } of ENV_REGISTRY) {
    assert.ok(purpose.trim(), `${name} must describe its purpose`);
    assert.ok(readBy.length > 0, `${name} must name at least one reader`);
  }
});
