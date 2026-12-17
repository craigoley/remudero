import { policyPath } from "#src/lib/policy.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Names a policy file to read in place of the committed one, so a suite can be run against a tuned copy. */
export const TUNED_POLICY_ENV = "RMD_TEST_TUNED_POLICY";

/** The committed plan/policy.yaml, or the tuned copy this process was asked to read. */
export function committedPolicyPath(): string {
  return process.env[TUNED_POLICY_ENV] || policyPath(REPO_ROOT);
}
