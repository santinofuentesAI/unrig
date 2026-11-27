/**
 * Codex CLI JSONL transcript adapter.
 * Supports session_meta, event_msg, and response_item envelopes.
 */

import {
  completeShellCall,
  emitClaimIfNonEmpty,
  emitPromptIfNonEmpty,
  emitReasoningIfNonEmpty,
  emitToolUseEdit,
  extractTextFromContent,
  parseApplyPatchText,
  parseExitCodeFromOutput,
} from "./shared.mjs";

const BOILERPLATE_USER_PREFIX_RE = /^(?:# AGENTS\.md instructions|<environment_context>|<user_instructions>)/i;

function parseArgsJson(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return { raw: String(raw) };
  }
}

export function parseCodexLine(rawLine, state, projectScripts = null) {
  let obj;
  try {
    obj = JSON.parse(rawLine);
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object") return [];

  const ts = obj.timestamp || "";
  const payload = obj.payload;
  if (!payload || typeof payload !== "object") return [];

  if (obj.type === "session_meta" && payload.cwd && !state.cwd) {
    state.cwd = payload.cwd;
    return [];
  }

  if (obj.type === "event_msg") {
    if (payload.type === "user_message" && typeof payload.message === "string") {
      return emitPromptIfNonEmpty(payload.message, ts, state);
    }
    if (payload.type === "agent_message" && typeof payload.message === "string") {
      return emitClaimIfNonEmpty(payload.message, ts, state);
    }
    return [];
  }

  if (obj.type !== "response_item") return [];

  if (payload.type === "message") {
    if (payload.role === "developer") return [];
    const text = extractTextFromContent(payload.content);
    if (!text) return [];
    if (payload.role === "user") {
      if (BOILERPLATE_USER_PREFIX_RE.test(text.trim())) return [];
      return emitPromptIfNonEmpty(text, ts, state);
    }
    if (payload.role === "assistant") {
      return emitClaimIfNonEmpty(text, ts, state);
    }
    return [];
  }

  if (payload.type === "reasoning") {
    const parts = [];
    if (Array.isArray(payload.summary)) {
      for (const s of payload.summary) {
        if (typeof s === "string") parts.push(s);
        else if (s && typeof s.text === "string") parts.push(s.text);
      }
    }
    if (typeof payload.text === "string") parts.push(payload.text);
    return emitReasoningIfNonEmpty(parts.join("\n"), ts, state);
  }

  if (payload.type === "function_call" || payload.type === "custom_tool_call") {
    const name = String(payload.name || "");
    const rawArgs = payload.arguments ?? payload.input ?? "";
    if (/^(?:shell|shell_command|exec_command|bash)$/i.test(name)) {
      const args = parseArgsJson(rawArgs);
      const cmd = Array.isArray(args.command) ? args.command.join(" ") : String(args.command || args.cmd || args.raw || "");
      const callId = payload.call_id || payload.id || `codex_${state.nextIndex}`;
      state.pendingShellCalls[callId] = { command: cmd, ts };
      return [];
    }
    if (/^apply_patch$/i.test(name)) {
      const patchText = typeof rawArgs === "string" ? rawArgs : String(rawArgs.patch || rawArgs.raw || "");
      return parseApplyPatchText(patchText, ts, state);
    }
    const args = parseArgsJson(rawArgs);
    return emitToolUseEdit(name, args, ts, state);
  }

  if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
    const callId = payload.call_id || payload.id;
    const output = typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output || "");
    const exitCode = parseExitCodeFromOutput(output, false);
    return completeShellCall(callId, output, exitCode, ts, state, projectScripts);
  }

  return [];
}
