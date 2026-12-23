import type { WorkerProviderId } from "./config-schema.js";
import type { Config } from "./config.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";

/** A worker was about to start on a provider whose sandbox this run has not proven. Thrown before any launch. */
export class UnprovenProviderError extends RmdError {
  readonly reasonClass = "provider_unproven";
  /** `model` is the one the refused worker was about to run on, so its proof can name the same one. */
  constructor(readonly provider: WorkerProviderId, readonly model?: string) {
    super("child_process", GENERIC_EXIT_CODE, `provider '${provider}' has no passed sandbox probe in this run`, { provider });
    this.name = "UnprovenProviderError";
  }
}

/**
 * The config a probe pinned to `provider` runs under. A pinned Codex worker reads no capacity, so without a model named here
 * its spawn is refused, and a host that lets the router choose its Codex model names none.
 */
export function pinnedProbeConfig(config: Config, provider: WorkerProviderId | undefined, model: string | undefined): Config {
  return provider === "codex" && model !== undefined
    ? { ...config, workerProviders: { ...config.workerProviders, codexModel: model } } : config;
}

/** Which providers this run has proven, and how it proves another one. */
export interface ProviderProofGate {
  /** `undefined` (a probe that never said where it ran) proves nothing. */
  markProven(provider: WorkerProviderId | undefined): void;
  /** Turns the gate on: until a run hands over its prover, its preflight has not finished. */
  proveWith(prove: (provider: WorkerProviderId, model?: string) => Promise<void>): void;
  /** Given to every spawn; the router calls it with the provider and model it chose, before it launches anything. */
  assertProven(provider: WorkerProviderId, model?: string): void;
  /** A sandbox failed its proof: from here on this run starts no worker on any provider. */
  refuse(reason: Error): void;
  /** Throws the refusal. For a caller whose worker helper may have turned the thrown refusal into an ordinary outcome. */
  assertNotRefused(): void;
  /**
   * Run `start`, and when it stops at {@link assertProven}, prove that provider and start again. The
   * refused start has already returned its memory and its slot, so the probe never waits on them.
   * A second start may choose another provider. It ends: each round proves one more, or throws.
   */
  launch<T>(start: () => Promise<T>): Promise<T>;
}

export function createProviderProofGate(): ProviderProofGate {
  const proven = new Set<WorkerProviderId>();
  let prove: ((provider: WorkerProviderId, model?: string) => Promise<void>) | undefined;
  let refusal: Error | undefined;
  const assertNotRefused = (): void => { if (refusal !== undefined) throw refusal; };
  return {
    markProven: (provider) => { if (provider !== undefined) proven.add(provider); },
    proveWith: (next) => { prove = next; },
    assertProven: (provider, model) => { if (!proven.has(provider)) throw new UnprovenProviderError(provider, model); },
    refuse: (reason) => { refusal ??= reason; },
    assertNotRefused,
    launch: async (start) => {
      for (;;) {
        assertNotRefused();
        try {
          return await start();
        } catch (error) {
          if (!(error instanceof UnprovenProviderError) || prove === undefined || proven.has(error.provider)) throw error;
          await prove(error.provider, error.model);
          proven.add(error.provider);
        }
      }
    },
  };
}
