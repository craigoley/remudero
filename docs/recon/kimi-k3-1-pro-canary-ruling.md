# Kimi-K3.1-Pro canary ruling status

Checkout observation at `532a509615539537392e323a567d2d4ed4feb93b`; HEAD and the locally
stored `origin/main` ref are identical. This report does not establish remote freshness.

Ruling present on main: no

`DECISIONS.md` in this checkout contains no entry dated 2026-12-02 about Kimi-K3.1-Pro;
neither that date nor that model name occurs anywhere in the file.

2026-10-27 entry 7 clause: see [DECISIONS.md, 2026-10-27 entry 7](../../DECISIONS.md).

Pinning test change required: yes

For a controlled canary that places Kimi-K3.1-Pro in a mounted cash route, fallback,
or Sonnet alternative, the existing exclusions in
[`no cash lead row names Kimi-K3.1-Pro`](../../test/routing/kimi-k3-1-pro-is-priced-and-off-every-lead.test.ts)
would need to change: the test asserts its absence from all three populations.
An isolated bake-off arm is already supported by the same test file and does not require
changing those routing exclusions.

Canary decision owner: operator

Whether the canary may run remains the operator's decision.
