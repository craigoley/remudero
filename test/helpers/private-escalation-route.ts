/** W1-T18911: the escalation route a test suite files into, already confirmed private. */
import { beforeEach } from "node:test";
import { privacyRefusalSync } from "#src/lib/plan-destination.js";

/** Confirm each repository private before every test in this file, so a suite about something else needs no visibility
 *  answer of its own and its recorded `gh` calls stay as they were. A suite about the check itself must not call this. */
export function confirmPrivateRepositories(...repositories: string[]): void {
  beforeEach(() => { for (const repository of repositories) privacyRefusalSync(repository, () => "true"); });
}

/** Name `repository` as this file's escalation route, confirmed private. */
export function escalateIntoPrivate(repository: string): void {
  process.env.RMD_ESCALATION_REPOSITORY ??= repository;
  confirmPrivateRepositories(repository);
}
