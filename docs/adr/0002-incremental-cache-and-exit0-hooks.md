# ADR 0002: Incremental Byte-Offset Cache & Non-Crashing Hook Protocol

- **Status:** Accepted
- **Date:** 2026-11-29

## Context
Stop hooks run synchronously after agent turns. Re-parsing multi-megabyte JSONL transcripts from byte 0 degrades latency, and returning non-zero exit codes or malformed JSON breaks Claude Code / Cursor hook contracts.

## Decision
1. Persist byte offsets and prior parsed events in `.unrig/cache/` (`src/ir/cursor-cache.mjs`) for incremental tail reads (`loadSessionIncremental`).
2. Communicate block decisions strictly via exit code `0` and vendor-validated JSON (`{ decision: "block", reason }` for Claude `Stop`, `{ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }` for `SessionStart`, `{ followup_message }` for Cursor `stop`).
3. Normalize hook binary paths with POSIX forward slashes (`/`), so generated `.claude/settings.local.json`, `.cursor/hooks.json`, and Git `pre-commit` scripts execute on Linux, macOS, and Windows Git Bash.

## Consequences
- Incremental evaluation avoids full-file reparsing on long sessions.
- Circuit breaker (`maxInterventions`) prevents infinite stop-hook loops.
