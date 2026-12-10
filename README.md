# dsh-token-optimizer (Token-Saving Plugin for DeepSeek Harness)

Read [README.zh.md](README.zh.md) for the full Chinese documentation.

## What it does

1. `/token-report` — a zero-token-cost human command that prints provider-reported billing tokens (`uncached input / cache read / cache write / output`) with explicit metric labels. The heuristic `contextBreakdown` is shown only as attribution, never as the billing gate.
2. Session-level tool-output budget — hooks `tools/post-execute` to accumulate estimated tool-output tokens per session; once over budget, large results are spilled to `ctx.spillStore` and replaced by a visible pointer using the **official** `dsh-spill-policy` notice format (recognized by `hasSpillNotice`).

## Boundaries

No new compaction/folding engine (billion-context and dsh-compaction already run), no in-flight request rewriting, zero model-facing tools (no schema cost). Switching to a cheaper model saves money, not tokens, and is explicitly out of scope.

## Install (zero manual toggle)

```bash
dsh plugin --profile <profile> add file:<absolute-path-to-this-directory>
```

The bundle patch inserts one plugin row. Defaults are self-sufficient; no edit to `cordis.patch.yml` is needed. Without HMR, one restart is required; afterwards there is no switch.

## Verification status (2026-12-10)

Mechanism and install chain verified; the ≥50% cost-reduction claim is **NOT** yet proven by a clean A/B. See `TEST-REPORT.md` and `PLAN.md`. A controlled A/B harness is provided in `scripts/ab-test.mjs`.

## Security

If a `DEEPSEEK_API_KEY` has ever appeared in plaintext output, rotate it at the provider immediately. The shipped scripts inject the key into a child process env only and never print it.
