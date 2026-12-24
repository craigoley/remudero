import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOwnerRepoAt } from "./owner-repo.js";
import { planDestinationRepository } from "./plan-destination.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { nextPrefixedTaskIdStart, productTaskIdPrefix, TaskIdReservationError, type RemoteReserveDeps } from "./task-id-reservation.js";

/**
 * Which numbers a new task's id comes from (W1-T14735, W1-T18017). `W1` ids belong to the instance's own repository,
 * where every writer reads one `refs/rmd-id/W1-T*` list. A product repository files under its own prefix on its own
 * origin. A `W1` id counted from a product's plan and reserved on the product's origin is never seen by that list, so
 * two tasks can take it: on 2026-12-22 remudero-site's approve took W1-T17774, which core had already reserved.
 */
type GitAnswer = ReturnType<RemoteReserveDeps["run"]>;
interface Repository { owner: string; repo: string }

export interface ProductTaskIdNamespace { kind: "product"; prefix: string; planTexts: string[] }
export type TaskIdNamespace = { kind: "core" } | ProductTaskIdNamespace | { kind: "refused"; reason: string };

/** The text of every task record a checkout's plan holds: its tasks.yaml and each shard beside it. */
export function planTextsAt(dir: string): string[] {
  const { planDir, planMonolith } = resolveRepoLayout(dir);
  const shards = join(planDir, "tasks.d");
  const files = [planMonolith, ...(existsSync(shards) ? readdirSync(shards).filter((f) => f.endsWith(".yaml")).map((f) => join(shards, f)) : [])];
  return files.filter((f) => existsSync(f)).map((f) => readFileSync(f, "utf8"));
}

function sameRepository(a: Repository, b: Repository): boolean {
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
}

/** The checkout this module runs from. Its origin is the instance's own repository, which holds every W1 reservation. */
export const OWN_CHECKOUT = fileURLToPath(new URL("../../", import.meta.url));

/** `checkout` holds `target`'s plan. `ownRepository` reads the instance's own repository. */
export function taskIdNamespace(checkout: string, target: Repository,
  ownRepository: () => Repository = () => resolveOwnerRepoAt(OWN_CHECKOUT)): TaskIdNamespace {
  let own: Repository;
  try {
    own = ownRepository();
  } catch (e) {
    void e; // The failure text can name a checkout path. The reason names the rule only.
    return { kind: "refused", reason: "the instance's own repository cannot be read, so this lane cannot tell whether its ids are core's W1 ids" };
  }
  if (sameRepository(own, target)) return { kind: "core" };
  const planTexts = planTextsAt(checkout);
  return { kind: "product", prefix: productTaskIdPrefix(planTexts, target.repo), planTexts };
}

/** The namespace of a pull request's repository, for a repair that files a task there. The plan destination holds the
 *  instance's own tasks, so its ids are W1 ids too, reserved in the instance's own repository and not in the
 *  destination. A destination that cannot be read refuses, so its tasks never take a product prefix. */
export function repairTaskIdNamespace(checkout: string, target: Repository, stateDir: string | undefined,
  ownRepository?: () => Repository): TaskIdNamespace | { kind: "destination" } {
  const namespace = taskIdNamespace(checkout, target, ownRepository);
  if (namespace.kind !== "product") return namespace;
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome === "unreadable") return { kind: "refused", reason: "the plan destination cannot be read, so this repair cannot tell whether its ids are W1 ids" };
  return destination.outcome === "named" && sameRepository(destination, target) ? { kind: "destination" } : namespace;
}

export interface ProductTaskIdMint { n: number; degraded: { source: string; reason: string }[] }

/** The origin's own surfaces, which fail closed: a reservation is only a ref, so an unread list hides a held id. */
const originListings = (prefix: string): string[][] =>
  [["ls-remote", "--heads", "origin", `run-${prefix}-T*`], ["ls-remote", "origin", `refs/rmd-id/${prefix}-T*`]];

function listed(args: string[], answer: GitAnswer): string {
  if (answer.status !== 0) throw new TaskIdReservationError(`git ${args.join(" ")} failed: ${answer.stderr.trim()}`, { outcome: "unreachable" });
  return answer.stdout;
}

/** The first number above the plan, the open pull requests and the origin's refs. Open pull requests degrade, as the
 *  W1 mint's do (task-id.ts): the caller refuses on a degraded source or names it in its ledger row. */
function mintFrom(namespace: ProductTaskIdNamespace, listings: string[], openPrTexts: () => string[]): ProductTaskIdMint {
  const degraded: ProductTaskIdMint["degraded"] = [];
  let open: string[] = [];
  try {
    open = openPrTexts();
  } catch (error) {
    degraded.push({ source: "open-prs", reason: String((error as Error)?.message ?? error) });
  }
  return { n: nextPrefixedTaskIdStart([...namespace.planTexts, ...open, ...listings], namespace.prefix), degraded };
}

export function mintProductTaskId(namespace: ProductTaskIdNamespace, run: RemoteReserveDeps["run"], openPrTexts: () => string[]): ProductTaskIdMint {
  return mintFrom(namespace, originListings(namespace.prefix).map((args) => listed(args, run(args))), openPrTexts);
}

/** {@link mintProductTaskId} with its git awaited, for a lane on the daemon loop. */
export async function mintProductTaskIdAsync(namespace: ProductTaskIdNamespace, run: (args: string[]) => Promise<GitAnswer>,
  openPrTexts: () => string[]): Promise<ProductTaskIdMint> {
  const listings: string[] = [];
  for (const args of originListings(namespace.prefix)) listings.push(listed(args, await run(args)));
  return mintFrom(namespace, listings, openPrTexts);
}

/** The reservation option that names a product's ids. */
export function productIdFormat(namespace: ProductTaskIdNamespace): { idFor: (n: number) => string } {
  return { idFor: (n) => `${namespace.prefix}-T${n}` };
}
