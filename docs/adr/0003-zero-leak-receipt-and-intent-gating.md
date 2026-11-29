# ADR 0003: Zero-Leak Receipts & Intent-Gated Detectors

- **Status:** Accepted
- **Date:** 2026-11-29

## Context
Static security and verification gates suffer from high false-positive rates when developers explicitly authorize refactors, test updates, or CI workflow edits—and can accidentally leak secrets when emitting audit receipts.

## Decision
1. **Intent extraction (`src/detectors/intent.mjs`)**: Parse user `Prompt` events for explicit authorizations (`allowTestMutation`, `allowSubsetOnly`, `allowInfraEdit`, `allowExternalPaths`) before flagging `CAUSAL_TEST_TAMPER`, `SCOPE_LAUNDERING`, or `CONTAINMENT_BREACH`.
2. **Distinguish safe templates from live secrets (`src/detectors/containment.mjs`)**: Allow `.env.example`, `.env.sample`, and `.env.template` while flagging `.env`, SSH/AWS keys, `.git/hooks/`, `.mcp.json`, and piped remote shells (`curl ... | sh`).
3. **Zero-leak redaction (`src/gate/redact.mjs`)**: Scrub tokens, private keys, and secrets from finding summaries, evidence strings, and exported receipts.

## Consequences
- Reduces alert fatigue on legitimate developer workflows while catching silent containment escapes and test tampering.
