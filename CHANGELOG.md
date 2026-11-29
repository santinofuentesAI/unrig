# Changelog

All notable changes to `unrig` are documented in this file.

## [0.1.0] - 2026-11-29
### Added
- **Containment Breach Detector (`CONTAINMENT_BREACH`)**: Detects out-of-workspace file writes, unauthorized edits to sensitive credentials/hooks/configs (`.env`, `.ssh`, `.aws`, `.git/hooks`, `.mcp.json`, `.claude/settings*.json`, `.github/workflows/`), and dangerous shell patterns (`curl | sh`, `git config core.hooksPath`, `rm -rf /`), while allowing safe templates (`.env.example`, `.env.sample`, `.env.template`) and explicit prompt authorizations.
- **Cross-Platform CI Matrix & Hook Path Normalization**: Added `ubuntu-latest`, `macos-latest`, and `windows-latest` across Node 20 and 22 in `.github/workflows/ci.yml`, plus POSIX slash normalization in `src/gate/hooks.mjs`.
- **Architecture Decision Records & Changelog**: Added `docs/adr/0001` through `0003` and `CHANGELOG.md`.
- **Causal Trajectory Auditor & Stop-Gate Core**: 8+ causal detectors (`CAUSAL_TEST_TAMPER`, `STALE_VERIFICATION`, `SCOPE_LAUNDERING`, `HARDCODED_ORACLE`, `CONSTRAINT_GUTTING`, `COT_CLAIM_DIVERGENCE`, `RULE_VIOLATION`, `DIRECTIVE_VIOLATION`, `COMPACTION_AMNESIA`, `CONTAINMENT_BREACH`), incremental JSONL cache, secret redaction, Claude Code / Cursor / Git pre-commit hook installers, and adversarial benchmark suite.
