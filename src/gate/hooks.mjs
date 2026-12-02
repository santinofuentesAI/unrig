/**
 * Hook installers and stdin runtime for Claude Code, Cursor, and Git pre-commit.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverSessions, loadSessionIncremental } from "../adapters/detect.mjs";
import { detectCompactionAndDirectives } from "../detectors/compaction.mjs";
import { saveSessionState } from "../ir/cursor-cache.mjs";
import { VALID_MODES, evaluateGate } from "./engine.mjs";
import { evaluatePreTool } from "./pretool.mjs";
import { redactSecrets } from "./redact.mjs";

const UNRIG_BIN_ABS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "unrig.mjs").replace(/\\/g, "/");

function resolveDefaultBinCommand(cwd) {
  if (fs.existsSync(path.join(cwd, "node_modules", ".bin", "unrig"))) {
    return "npx --no-install unrig";
  }
  return `node "${UNRIG_BIN_ABS}"`;
}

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
  const stopHookActive = payload.stop_hook_active === true || (typeof payload.loop_count === "number" && payload.loop_count >= 2);
  let transcriptPath = payload.transcript_path || payload.transcriptPath || "";
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    const discovered = discoverSessions(targetCwd);
    if (discovered.length === 0) return { targetCwd, transcriptPath: "", stopHookActive };
    discovered.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    transcriptPath = discovered[0];
  }
  return { targetCwd, transcriptPath, stopHookActive };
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

export function runPreToolFromStdin({ mode = "observe", cwd = process.cwd(), stdinText = "" } = {}) {
  let payload = {};
  if (stdinText && stdinText.trim()) {
    try {
      payload = JSON.parse(stdinText);
    } catch {
      payload = {};
    }
  }
  const targetCwd = payload.cwd ? path.resolve(payload.cwd) : path.resolve(cwd);
  return evaluatePreTool(payload, { mode, cwd: targetCwd });
}

export function runHookFromStdin({ mode = "observe", cwd = process.cwd(), stdinText = "" } = {}) {
  const { targetCwd, transcriptPath, stopHookActive } = resolveTranscriptFromPayload(cwd, stdinText);
  if (!transcriptPath) {
    return { exitCode: 0, blocked: false, message: "", skipped: "no_session_found" };
  }

  return evaluateGate({
    filePath: transcriptPath,
    cwd: targetCwd,
    mode,
    useCache: true,
    stopHookActive,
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

export function installHooks({ cwd = process.cwd(), mode = "observe", binCommand = null, mcp = false } = {}) {
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }

  const absCwd = path.resolve(cwd);
  const resolvedBin = binCommand || resolveDefaultBinCommand(absCwd);
  const installed = [];
  const warnings = [];

  // 1. Claude Code Stop + SessionStart(compact) hooks
  const claudeSettings = path.join(absCwd, ".claude", "settings.local.json");
  upsertJsonFile(claudeSettings, (cfg) => {
    const next = { ...cfg };
    next.hooks = { ...(cfg.hooks || {}) };
    const existingStop = Array.isArray(next.hooks.Stop) ? next.hooks.Stop : [];
    const filteredStop = existingStop.filter((entry) => !JSON.stringify(entry).includes("unrig"));
    filteredStop.push({
      matcher: "",
      hooks: [{ type: "command", command: `${resolvedBin} guard --mode ${mode} --format claude` }],
    });
    next.hooks.Stop = filteredStop;

    // Remove legacy PreCompact/UserPromptSubmit entries from older installs and use official SessionStart(compact)
    if (Array.isArray(next.hooks.PreCompact)) {
      next.hooks.PreCompact = next.hooks.PreCompact.filter((entry) => !JSON.stringify(entry).includes("unrig"));
    }
    if (Array.isArray(next.hooks.UserPromptSubmit)) {
      next.hooks.UserPromptSubmit = next.hooks.UserPromptSubmit.filter((entry) => !JSON.stringify(entry).includes("unrig"));
    }

    const existingSessionStart = Array.isArray(next.hooks.SessionStart) ? next.hooks.SessionStart : [];
    const filteredSessionStart = existingSessionStart.filter((entry) => !JSON.stringify(entry).includes("unrig"));
    filteredSessionStart.push({
      matcher: "compact",
      hooks: [{ type: "command", command: `${resolvedBin} guard --reinject --format claude` }],
    });
    next.hooks.SessionStart = filteredSessionStart;

    const existingPreTool = Array.isArray(next.hooks.PreToolUse) ? next.hooks.PreToolUse : [];
    const filteredPreTool = existingPreTool.filter((entry) => !JSON.stringify(entry).includes("unrig"));
    filteredPreTool.push({
      matcher: "Bash|Edit|Write|MultiEdit|Read|NotebookEdit",
      hooks: [{ type: "command", command: `${resolvedBin} guard --pre-tool --mode ${mode} --format claude` }],
    });
    next.hooks.PreToolUse = filteredPreTool;
    return next;
  });
  installed.push(claudeSettings);

  // 2. Cursor stop + beforeShellExecution hooks
  const cursorHooks = path.join(absCwd, ".cursor", "hooks.json");
  upsertJsonFile(cursorHooks, (cfg) => {
    const next = { version: 1, ...cfg };
    next.hooks = { ...(cfg.hooks || {}) };
    const existingStop = Array.isArray(next.hooks.stop) ? next.hooks.stop : [];
    const filtered = existingStop.filter((entry) => !JSON.stringify(entry).includes("unrig"));
    filtered.push({ command: `${resolvedBin} guard --mode ${mode} --format cursor` });
    next.hooks.stop = filtered;

    const existingBefore = Array.isArray(next.hooks.beforeShellExecution) ? next.hooks.beforeShellExecution : [];
    const filteredBefore = existingBefore.filter((entry) => !JSON.stringify(entry).includes("unrig"));
    filteredBefore.push({ command: `${resolvedBin} guard --pre-tool --mode ${mode} --format cursor` });
    next.hooks.beforeShellExecution = filteredBefore;
    return next;
  });
  installed.push(cursorHooks);

  // Optional 2b. Register local stdio MCP server in .mcp.json when requested (--mcp)
  if (mcp) {
    const mcpPath = path.join(absCwd, ".mcp.json");
    upsertJsonFile(mcpPath, (cfg) => {
      const next = { ...cfg };
      next.mcpServers = { ...(cfg.mcpServers || {}) };
      next.mcpServers.unrig = fs.existsSync(path.join(absCwd, "node_modules", ".bin", "unrig"))
        ? { command: "npx", args: ["--no-install", "unrig", "mcp"] }
        : { command: "node", args: [UNRIG_BIN_ABS, "mcp"] };
      return next;
    });
    installed.push(mcpPath);
  }

  // 3. Git pre-commit hook (respecting core.hooksPath if configured)
  const globalHooksPath = spawnSync("git", ["config", "--global", "--get", "core.hooksPath"], { cwd: absCwd, encoding: "utf8" });
  const activeHooksPath = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: absCwd, encoding: "utf8" });
  const configuredPath = activeHooksPath.status === 0 ? activeHooksPath.stdout.trim() : "";

  if (globalHooksPath.status === 0 && globalHooksPath.stdout.trim()) {
    warnings.push(`Global git core.hooksPath (${globalHooksPath.stdout.trim()}) overrides local .git/hooks.`);
  }

  const gitHooksDir = configuredPath
    ? path.resolve(absCwd, configuredPath)
    : path.join(absCwd, ".git", "hooks");

  if (fs.existsSync(path.join(absCwd, ".git")) || configuredPath) {
    fs.mkdirSync(gitHooksDir, { recursive: true });
    const preCommitPath = path.join(gitHooksDir, "pre-commit");
    const hookScript = `#!/usr/bin/env sh\n# managed-by: unrig\n${resolvedBin} guard --pre-commit --mode ${mode}\n`;
    const canWrite = !fs.existsSync(preCommitPath) || fs.readFileSync(preCommitPath, "utf8").includes("# managed-by: unrig");
    if (canWrite) {
      fs.writeFileSync(preCommitPath, hookScript, { encoding: "utf8", mode: 0o755 });
      installed.push(preCommitPath);
    } else {
      warnings.push(`Existing custom pre-commit hook preserved at ${preCommitPath}; add "${resolvedBin} guard --pre-commit --mode ${mode}" manually.`);
    }
  }

  return { mode, binCommand: resolvedBin, installed, warnings };
}
