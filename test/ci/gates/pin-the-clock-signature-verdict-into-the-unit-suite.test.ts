/**
 * THE CLOCK-SIGNATURE VERDICT IS PINNED IN THE UNIT SUITE — W1-T16605.
 *
 * Runs the ratchet's `--check` on the committed tree, so growth fails a unit pass with no workflow edit.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { main } from "#scripts/clock-signature-ratchet.mjs";

function committedClockSignatureVerdict(): number {
  return main(["--check", "--root", REPO_ROOT]);
}

test("the committed tree passes the clock-signature check verdict", () => {
  assert.equal(committedClockSignatureVerdict(), 0, "see the clock-signature-ratchet output above for the grown rows");
});
