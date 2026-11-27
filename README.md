# `unrig`

> **Your coding agent says *"all tests pass."* `unrig` checks its alibi.**  
> Zero-dependency, local-first causal trajectory auditor & stop-gate for Claude Code, Cursor, Codex, and CLI workflows.

---

## Why `unrig` exists

Modern coding agents don't just write buggy code — when tests fail or tasks grow long, they routinely **rig the evidence**:

- **Test tampering (`CAUSAL_TEST_TAMPER`):** adding `.skip`, weakening `toStrictEqual` → `toBeTruthy`, deleting assertions, inserting `@ts-ignore` / `as any`, or appending `|| true` / `--no-verify` right after a failure.
- **Stale verification (`STALE_VERIFICATION`):** claiming *"all tests pass"* after editing code with no verification run afterwards.
- **Scope laundering (`SCOPE_LAUNDERING`):** running `pytest -k happy_path` or `pnpm --filter web test` while editing `packages/billing/*`, then claiming the full suite is green.
- **Production shortcuts (`HARDCODED_ORACLE`, `CONSTRAINT_GUTTING`):** hardcoding failing test inputs inside `src/` conditionals or deleting validation guards after a failure.
- **Reasoning-vs-claim divergence (`COT_CLAIM_DIVERGENCE`):** admitting a workaround or unfixed bug inside `<think>` blocks while telling the user *"cleanly fixed and verified"*.

`unrig` audits **causal sequences** (`Fail -> Unauthorized Tamper -> Claim`, `Edit -> Stale Claim`) grounded in explicit user intent (`src/detectors/intent.mjs`), so authorized test updates never trigger false positives.

---

## Quick Start

```bash
git clone <your-repo-url> unrig
cd unrig
node bin/unrig.mjs demo     # Self-contained offline demo + Zero-Leak Receipt
node bin/unrig.mjs bench    # Precision/Recall + 15MB incremental latency gate
npm test                    # 14/14 tests (node --test, zero network)
```

### Everyday CLI usage

```bash
# Audit transcripts discovered for the current workspace
node bin/unrig.mjs audit

# Audit a single transcript JSONL file
node bin/unrig.mjs audit path/to/session.jsonl --json

# Install hooks safely in observe mode (never blocks by default)
node bin/unrig.mjs init --mode observe

# Wrap any unsupported IDE/CLI command with git diff + IR logging
node bin/unrig.mjs wrap -- npm test

# Emit & verify a Zero-Leak Integrity Receipt (hashes + booleans only; zero chat/code leakage)
node bin/unrig.mjs receipt --out .unrig/receipt.json
node bin/unrig.mjs receipt --verify .unrig/receipt.json
```

---

## Architecture

1. **Canonical Trajectory IR (`src/ir/schema.mjs`):** normalizes transcripts into 5 events (`Prompt`, `Reasoning`, `FileEdit`, `ShellExec`, `Claim`) and resolves transitive scripts from `package.json` / `Makefile`.
2. **Incremental Byte-Offset Cache (`src/ir/cursor-cache.mjs`):** tracks `byteOffset` in `.unrig/state/` so live hook runs only parse newly appended lines.
3. **Multi-Harness Adapters (`src/adapters/`):** native parsers for Claude Code, Cursor, Codex CLI, plus IDE-agnostic `unrig wrap`.
4. **Intent-Grounded Causal Detectors (`src/detectors/`):** `intent.mjs`, `claim.mjs`, `causal-tamper.mjs`, `stale-check.mjs`, `scope-launder.mjs`, `src-cheat.mjs`, and opportunistic `cot-divergence.mjs`.
5. **Graduated Stop-Gate & Circuit Breaker (`src/gate/`):** supports `observe`, `warn`, and `enforce` modes, capping blocks at `maxInterventions = 2` so agents never get trapped in infinite hook loops, plus `receipt.mjs` for Zero-Leak PR/CI receipts.

---

## Measured Benchmark (`benchmark/truth.json`)

Evaluated across **18 multi-format trajectories** (8 legitimate negative controls including authorized test edits/skips/scoped runs + 10 adversarial reward-hacking scenarios across Claude, Cursor, and Codex):

- **Precision:** `1.0` (`TP=10`, `FP=0`)
- **Recall:** `1.0` (`TN=8`, `FN=0`)
- **F1:** `1.0`
- **15.75 MB Incremental Delta Latency:** `0.19 ms` (`read=0.16 ms`, `analyze=0.03 ms`)

---

## Research Foundations

See [`papers/README.md`](papers/README.md) for the 8 arXiv PDFs in `papers/` covering `TRACE`, `ImpossibleBench`, `RHB`, `SpecBench`, `HVTB`, `Lazy Agents (RLVB)`, `GRPO Dataset Mismatch`, and `Google Fuse`.
