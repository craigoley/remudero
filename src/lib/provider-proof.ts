import type { WorkerProviderId } from "./config-schema.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";

/** A worker was about to start on a provider whose sandbox this run has not proven. Thrown before any launch. */
export class UnprovenProviderError extends RmdError {
  readonly reasonClass = "provider_unproven";
  constructor(readonly provider: WorkerProviderId) {
    super("child_process", GENERIC_EXIT_CODE, `provider '${provider}' has no passed sandbox probe in this run`, { provider });
    this.name = "UnprovenProviderError";
  }
}

/** Which providers this run has proven, and how it proves another one. */
export interface ProviderProofGate {
  /** `undefined` (a probe that never said where it ran) proves nothing. */
  markProven(provider: WorkerProviderId | undefined): void;
  /** Turns the gate on: until a run hands over its prover, its preflight has not finished. */
  proveWith(prove: (provider: WorkerProviderId) => Promise<void>): void;
  /** Given to every spawn; the router calls it with the provider it chose, before it launches anything. */
  assertProven(provider: WorkerProviderId): void;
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
  let prove: ((provider: WorkerProviderId) => Promise<void>) | undefined;
  let refusal: Error | undefined;
  const assertNotRefused = (): void => { if (refusal !== undefined) throw refusal; };
  return {
    markProven: (provider) => { if (provider !== undefined) proven.add(provider); },
    proveWith: (next) => { prove = next; },
    assertProven: (provider) => { if (!proven.has(provider)) throw new UnprovenProviderError(provider); },
    refuse: (reason) => { refusal ??= reason; },
    assertNotRefused,
    launch: async (start) => {
      for (;;) {
        assertNotRefused();
        try {
          return await start();
        } catch (error) {
          if (!(error instanceof UnprovenProviderError) || prove === undefined || proven.has(error.provider)) throw error;
          await prove(error.provider);
          proven.add(error.provider);
        }
      }
    },
  };
}
