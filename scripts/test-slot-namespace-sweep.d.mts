import type { sweepEndedNamespaceTestSlots } from "../src/lib/test-slot.ts";

export interface NamespaceSweepCliRow { step: string; dir?: string; slot?: string; outcome: string; reason: string }
export function runNamespaceSweep(argv: string[], seams?: Parameters<typeof sweepEndedNamespaceTestSlots>[1]): { rows: NamespaceSweepCliRow[]; status: number };
export function main(argv: string[], print?: (line: string) => void, seams?: Parameters<typeof sweepEndedNamespaceTestSlots>[1]): number;
