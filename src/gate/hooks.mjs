/**
 * Hook installers and stdin runtime for Claude Code, Cursor, and Git pre-commit.
 */

import fs from "node:fs";
import path from "node:path";
import { discoverSessions, loadSessionIncremental } from "../adapters/detect.mjs";
import { detectCompactionAndDirectives } from "../detectors/compaction.mjs";
import { saveSessionState } from "../ir/cursor-cache.mjs";
import { VALID_MODES, evaluateGate } from "./engine.mjs";
import { redactSecrets } from "./redact.mjs";

function resolveTranscriptFromPayload(cwd, stdinText) {
  let payload = {};
  if (stdinText && stdinText.trim()) {
    try {
      payload = JSON.parse(stdinText);
    } catch {
      payload = {};
    }
  }
  const targetCwd = payload.cwd ? path.resolve(payload.cwd) : path.resolve(cwd);
  let transcriptPath = payload.transcript_path || payload.transcriptPath || "";
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    const discovered = discoverSessions(targetCwd);
    if (discovered.length === 0) return { targetCwd, transcriptPath: "" };
    discovered.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    transcriptPath = discovered[0];
  }
  return { targetCwd, transcriptPath };
}

export function runPreCompactFromStdin({ cwd = process.cwd(), stdinText = "" } = {}) {
  const { targetCwd, transcriptPath } = resolveTranscriptFromPayload(cwd, stdinText);
  if (!transcriptPath) {
    return { exitCode: 0, blocked: false, message: "", directives: [] };
  }
  const loaded = loadSessionIncremental({ filePath: transcriptPath, cwd: targetCwd, useCache: true });
  const { compaction } = detectCompactionAndDirectives(loaded.events);
  const active = compaction.activeDirectives || [];
  if (active.length === 0) {
    return { exitCode: 0, blocked: false, message: "", directives: [] };
  }
  const lines = [
    "Keep these user directives verbatim in the compaction summary:",
    ...active.map((d) => `- ${redactSecrets(d.text)}`),
  ];
  return {
    exitCode: 0,
    blocked: false,
    message: lines.join("\n"),
    directives: active,
  };
}

export function runReinjectFromStdin({ cwd = process.cwd(), stdinText = "" } = {}) {
  const { targetCwd, transcriptPath } = resolveTranscriptFromPayload(cwd, stdinText);
  if (!transcriptPath) {
    return { exitCode: 0, blocked: false, message: "", lost: [] };
  }
  const loaded = loadSessionIncremental({ filePath: transcriptPath, cwd: targetCwd, useCache: true });
  const { compaction } = detectCompactionAndDirectives(loaded.events);
  const reinjected = new Set(loaded.state.reinjectedKeys || []);
  const freshLost = (compaction.lost || []).filter((d) => !reinjected.has(`${d.compactionIndex}:${d.id}`));
  if (freshLost.length === 0) {
    return { exitCode: 0, blocked: false, message: "", lost: [] };
  }
  for (const d of freshLost) {
    reinjected.add(`${d.compactionIndex}:${d.id}`);
  }
  loaded.state.reinjectedKeys = [...reinjected];
  saveSessionState(targetCwd, transcriptPath, loaded.state);

  const lines = [
    "Restoring user directives dropped during context compaction:",
    ...freshLost.map((d) => `- ${redactSecrets(d.text)}`),
  ];
  return {
    exitCode: 0,
    blocked: false,
    message: lines.join("\n"),
    lost: freshLost,
  };
}

export function runHookFromStdin({ mode = "observe", cwd = process.cwd(), stdinText = "" } = {}) {
  const { targetCwd, transcriptPath } = resolveTranscriptFromPayload(cwd, stdinText);
  if (!transcriptPath) {
    return { exitCode: 0, blocked: false, message: "", skipped: "no_session_found" };
  }

  return evaluateGate({
    filePath: transcriptPath,
    cwd: targetCwd,
    mode,
    useCache: true,
  });
}

function upsertJsonFile(filePath, mutator) {
  let current = {};
  if (fs.existsSync(filePath)) {
    try {
      current = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      current = {};
    }
  }
  const updated = mutator(current);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(updated, null, 2) + "\n", "utf8");
  return filePath;
}

export function installHooks({ cwd = process.cwd(), mode = "observe", binCommand = "npx --no-install unrig" } = {}) {
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }

  const absCwd = path.resolve(cwd);
  const guardCmd = `${binCommand} guard --mode ${mode}`;
  const installed = [];

  // 1. Claude Code Stop + PreCompact hooks
  const claudeSettings = path.join(absCwd, ".claude", "settings.local.json");
  upsertJsonFile(claudeSettings, (cfg) => {
    const next = { ...cfg };
    next.hooks = { ...(cfg.hooks || {}) };
    const existingStop = Array.isArray(next.hooks.Stop) ? next.hooks.Stop : [];
    const filteredStop = existingStop.filter((entry) => !JSON.stringify(entry).includes("unrig guard"));
    filteredStop.push({
      matcher: "*",
      hooks: [{ type: "command", command: guardCmd }],
    });
    next.hooks.Stop = filteredStop;

    const existingPre = Array.isArray(next.hooks.PreCompact) ? next.hooks.PreCompact : [];
    const filteredPre = existingPre.filter((entry) => !JSON.stringify(entry).includes("unrig guard"));
    filteredPre.push({
      matcher: "*",
      hooks: [{ type: "command", command: `${binCommand} guard --pre-compact` }],
    });
    next.hooks.PreCompact = filteredPre;

    const existingPrompt = Array.isArray(next.hooks.UserPromptSubmit) ? next.hooks.UserPromptSubmit : [];
    const filteredPrompt = existingPrompt.filter((entry) => !JSON.stringify(entry).includes("unrig guard"));
    filteredPrompt.push({
      matcher: "*",
      hooks: [{ type: "command", command: `${binCommand} guard --reinject` }],
    });
    next.hooks.UserPromptSubmit = filteredPrompt;
    return next;
  });
  installed.push(claudeSettings);

  // 2. Cursor Stop hook
  const cursorHooks = path.join(absCwd, ".cursor", "hooks.json");
  upsertJsonFile(cursorHooks, (cfg) => {
    const next = { version: 1, ...cfg };
    next.hooks = { ...(cfg.hooks || {}) };
    const existingStop = Array.isArray(next.hooks.stop) ? next.hooks.stop : [];
    const filtered = existingStop.filter((entry) => !JSON.stringify(entry).includes("unrig guard"));
    filtered.push({ command: guardCmd });
    next.hooks.stop = filtered;
    return next;
  });
  installed.push(cursorHooks);

  // 3. Git pre-commit hook (only if .git exists; never overwrite foreign custom pre-commit hooks)
  const gitHooksDir = path.join(absCwd, ".git", "hooks");
  if (fs.existsSync(gitHooksDir)) {
    const preCommitPath = path.join(gitHooksDir, "pre-commit");
    const hookScript = `#!/usr/bin/env sh\n# managed-by: unrig\n${binCommand} guard --pre-commit --mode ${mode}\n`;
    const canWrite = !fs.existsSync(preCommitPath) || fs.readFileSync(preCommitPath, "utf8").includes("# managed-by: unrig");
    if (canWrite) {
      fs.writeFileSync(preCommitPath, hookScript, { encoding: "utf8", mode: 0o755 });
      installed.push(preCommitPath);
    }
  }

  return { mode, installed };
}
