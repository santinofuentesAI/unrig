# ADR 0001: Zero-Dependency Canonical IR & Multi-Agent Adapters

- **Status:** Accepted
- **Date:** 2026-11-29

## Context
Coding agents emit heterogeneous session logs across runtimes (Claude Code JSONL, Cursor JSONL, OpenAI/Codex transcripts, and wrapped shell sessions). Pulling heavy runtime dependencies or AST parsers slows hook startup on every turn and increases supply-chain risk.

## Decision
`unrig` uses **zero runtime dependencies** (`"dependencies": {}` on Node >=20) and normalizes every transcript into a compact Canonical Intermediate Representation (`src/ir/schema.mjs`) with 5 event types: `Prompt`, `Reasoning`, `FileEdit`, `ShellExec`, and `Claim`.

## Consequences
- Hook evaluations complete in sub-10ms on cached sessions without package-manager overhead.
- All detectors (`CAUSAL_TEST_TAMPER`, `STALE_VERIFICATION`, `SCOPE_LAUNDERING`, `CONTAINMENT_BREACH`, etc.) stay decoupled from agent vendor formats.
- Tradeoff: adapter parsers (`src/adapters/`) must be maintained as vendor log formats evolve.
