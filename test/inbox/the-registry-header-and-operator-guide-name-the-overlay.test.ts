import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { INSTANCE_REGISTRY_FIXTURE } from "#test/helpers/registry-fixtures.js";

test("W1-T16422 criterion 1: the registry header and operator guide name the overlay", () => {
  const registry = INSTANCE_REGISTRY_FIXTURE;
  const header = registry.slice(0, registry.indexOf("\ninstances:"));
  assert.ok(header.includes("RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml"));
  for (const field of ["service_user", "max_old_space_mb", "service_name", "watchdog_service_name",
    "watchdog_timer_name", "launcher_path", "revival_log", "gh_app_id", "gh_app_installation_id",
    "gh_app_private_key_path"]) {
    assert.ok(header.includes(field), `registry header names ${field}`);
  }
  const guide = readFileSync(join(REPO_ROOT, "docs/operator-guide.md"), "utf8");
  assert.ok(guide.includes("without RMD_INSTANCE_REGISTRY"));
});
