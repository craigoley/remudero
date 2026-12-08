import type { StagedInstallOutcome, StagedInstallOptions } from "../src/lib/staged-install.ts";

export interface InstallCheckoutRefreshRow { step: string; repo?: string; outcome?: string; reason?: string; hash?: string; [key: string]: unknown }
export interface InstallCheckoutRefreshSeams { install?: (repoDir: string, deps: StagedInstallOptions & { log: NonNullable<StagedInstallOptions["log"]> }) => StagedInstallOutcome | string }
export function refreshInstallCheckout(argv: string[], seams?: InstallCheckoutRefreshSeams): { rows: InstallCheckoutRefreshRow[]; status: number };
export function main(argv: string[], print?: (line: string) => void, seams?: InstallCheckoutRefreshSeams): number;
