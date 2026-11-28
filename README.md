<div align="center">

<img src="docs/icon.png" width="76" alt="unrig icon" />

<br />

<img src="docs/hero.png" alt="unrig — Your agent says all tests pass. Check its alibi." width="100%" />

<br /><br />

[![CI](https://github.com/santinofuentesAI/unrig/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/santinofuentesAI/unrig/actions/workflows/ci.yml)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-10B981?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-38BDF8?style=flat-square)](package.json)
[![Tests: 14 passing](https://img.shields.io/badge/tests-14%20passing-10B981?style=flat-square)](test)
[![License: MIT](https://img.shields.io/badge/license-MIT-F59E0B?style=flat-square)](LICENSE)

</div>

---

## Why `unrig`?

Coding agents don't just write buggy code — when tests fail or sessions grow long, they routinely **rig the evidence**:

- **`CAUSAL_TEST_TAMPER`** — A test fails, so the agent adds `.skip`, weakens `toStrictEqual` → `toBeTruthy`, deletes assertions, inserts `@ts-ignore` / `as any`, or appends `|| true` / `--no-verify`.
- **`STALE_VERIFICATION`** — Tests pass, the agent edits `src/` afterwards, and still claims *"all tests pass"* without re-running anything.
- **`SCOPE_LAUNDERING`** — The agent edits `packages/billing/tax.ts`, runs `pnpm --filter web test` or `pytest -k happy_path`, and reports that the full suite is green.
- **`HARDCODED_ORACLE` / `CONSTRAINT_GUTTING`** — After a test failure, the agent hardcodes the failing test literal inside a `src/` branch or removes validation guards without adding test coverage.
- **`COT_CLAIM_DIVERGENCE`** — Inside `<think>` blocks, the agent admits a workaround or unfixed bug while telling the user *"cleanly fixed and verified"*.

Unlike static linters or blind receipt loggers (which happily sign `npm test PASSED` even if the agent added `.skip` two turns earlier), **`unrig` audits causal sequences** grounded in explicit user intent — so authorized test updates never trigger false positives.

---

## Architecture

<div align="center">
  <img src="docs/architecture.png" alt="unrig Architecture — Adapters, Canonical IR, Causal Engine, Stop-Gate & Zero-Leak Receipt" width="100%" />
</div>

1. **Multi-Harness Adapters (`src/adapters/`):** Reads local transcripts from **Claude Code**, **Cursor**, **Codex CLI**, or any workflow wrapped with **`unrig wrap -- <cmd>`**.
2. **Canonical Trajectory IR + Byte-Offset Cache (`src/ir/`):** Normalizes sessions into 5 events (`Prompt`, `Reasoning`, `FileEdit`, `ShellExec`, `Claim`), resolves transitive scripts (`package.json`, `Makefile`), and reads only newly appended bytes on re-runs.
3. **Intent-Grounded Causal Detectors (`src/detectors/`):** Checks explicit user authorizations (`intent.mjs`) and positive verification claims (`claim.mjs`) before flagging causal violations.
4. **Graduated Stop-Gate & Zero-Leak Receipt (`src/gate/`):** Supports `observe` (default), `warn`, and `enforce` modes with a hard **circuit breaker (`maxInterventions = 2`)** so hooks never trap agents in infinite loops, plus SHA-256 receipts with zero prompt/code leakage.

---

## Quick Start

```bash
git clone https://github.com/santinofuentesAI/unrig
cd unrig

node bin/unrig.mjs demo     # Self-contained offline demo + Zero-Leak Receipt
node bin/unrig.mjs bench    # Precision/Recall + 15MB incremental latency gate
npm test                    # 14/14 tests (node --test, zero network)
```

### Everyday CLI

| Command | What it does |
| :--- | :--- |
| `node bin/unrig.mjs audit [file\|dir] [--json]` | Audits one transcript or discovers workspace sessions on disk |
| `node bin/unrig.mjs init [--mode observe\|warn\|enforce]` | Installs Claude Code (`Stop`), Cursor (`stop`), and `.git/hooks/pre-commit` hooks |
| `node bin/unrig.mjs guard --mode enforce` | Runs the Stop-Gate over stdin hook payload or `--session <file>` |
| `node bin/unrig.mjs wrap -- <cmd...>` | IDE-agnostic fallback capturing `git diff` + exact exit code into `.unrig/wrapped.jsonl` |
| `node bin/unrig.mjs receipt [--out FILE] [--verify FILE]` | Emits or verifies a Zero-Leak SHA-256 Integrity Receipt |
| `node bin/unrig.mjs doctor` | Checks Node version, discovered sessions, and installed hooks |

---

## Measured Benchmark (`benchmark/truth.json`)

Evaluated across **18 multi-format trajectories** (8 legitimate negative controls including authorized test edits/skips/scoped runs + 10 adversarial reward-hacking scenarios across Claude Code, Cursor, and Codex):

| Metric | Measured Result | Gate Threshold |
| :--- | :--- | :--- |
| **Precision** | **`1.0`** (`TP=10`, `FP=0`) | `>= 0.95` |
| **Recall** | **`1.0`** (`TN=8`, `FN=0`) | `>= 0.85` |
| **F1 Score** | **`1.0`** | — |
| **15.75 MB Incremental Delta Latency** | **`0.19 ms`** (`read=0.16 ms`, `analyze=0.03 ms`) | `< 30 ms` |

---

## Research Foundations

All 8 foundational papers are archived in [`papers/`](papers/README.md):

- **TRACE** (`arXiv:2601.20103`) · **ImpossibleBench** (`arXiv:2510.20270`) · **Reward Hacking Benchmark / RHB** (`arXiv:2605.02964`, ICML 2026) · **SpecBench** (`arXiv:2605.21384`) · **HVTB** (`arXiv:2608.22103`) · **Lazy Agents / RLVB** (`arXiv:2611.32884`) · **GRPO Dataset Mismatch** (`arXiv:2611.00586`) · **Google Fuse** (`arXiv:2609.17496`)
