// W1-T5378: `ci` only collapses the shard matrix; drop it beside real failures, keep it when alone. Generic over the
// failure's shape so a caller holding only check names (the shadow loop decision) applies the same rule.
export function dropDerivativeAggregateCiFailure<T extends { name: string }>(failures: readonly T[]): T[] {
  const others = failures.filter((f) => f.name !== "ci");
  return others.length > 0 ? others : [...failures];
}
