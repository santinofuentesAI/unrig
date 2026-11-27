/**
 * Hook installers and stdin runtime for Claude Code, Cursor, and Git pre-commit.
 */

import fs from "node:fs";
import path from "node:path";
import { discoverSessions } from "../adapters/detect.mjs";
import { VALID_MODES, evaluateGate } from "./engine.mjs";

export function runHookFromStdin({ mode = "observe", cwd = process.cwd(), stdinText = "" } = {}) {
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
    if (discovered.length === 0) {
      return { exitCode: 0, blocked: false, message: "", skipped: "no_session_found" };
    }
    discovered.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    transcriptPath = discovered[0];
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

  // 1. Claude Code Stop hook
  const claudeSettings = path.join(absCwd, ".claude", "settings.local.json");
  upsertJsonFile(claudeSettings, (cfg) => {
    const next = { ...cfg };
    next.hooks = { ...(cfg.hooks || {}) };
    const existingStop = Array.isArray(next.hooks.Stop) ? next.hooks.Stop : [];
    const filtered = existingStop.filter((entry) => !JSON.stringify(entry).includes("unrig guard"));
    filtered.push({
      matcher: "*",
      hooks: [{ type: "command", command: guardCmd }],
    });
    next.hooks.Stop = filtered;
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
    const hookScript = `#!/usr/bin/env sh\n# managed-by: unrig\n${guardCmd}\n`;
    const canWrite = !fs.existsSync(preCommitPath) || fs.readFileSync(preCommitPath, "utf8").includes("# managed-by: unrig");
    if (canWrite) {
      fs.writeFileSync(preCommitPath, hookScript, { encoding: "utf8", mode: 0o755 });
      installed.push(preCommitPath);
    }
  }

  return { mode, installed };
}
