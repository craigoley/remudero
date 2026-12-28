export const MIN_AUDIT_SHARE = 0.1;

export function isReusableOutcome(hosted: string, agree: boolean | undefined): boolean {
  return hosted === "pass" && agree === true;
}

export function proofReuseAuditShare(outcomes: readonly { agree: boolean }[]): number {
  let agreements = 0;
  for (const { agree } of outcomes) {
    agreements = agree ? agreements + 1 : 0;
  }
  return Math.max(MIN_AUDIT_SHARE, 1 / (1 + agreements));
}
