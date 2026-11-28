/**
 * Claude Code JSONL transcript adapter.
 */

import { makeCompactionEvent } from "../ir/schema.mjs";
import {
  cleanRootPlaceholder,
  completeShellCall,
  emitClaimIfNonEmpty,
  emitPromptIfNonEmpty,
  emitReasoningIfNonEmpty,
  emitToolUseEdit,
  parseExitCodeFromOutput,
} from "./shared.mjs";

export function parseClaudeLine(rawLine, state, projectScripts = null) {
  let obj;
  try {
    obj = JSON.parse(rawLine);
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object") return [];
  if (!state.cwd && obj.cwd && obj.cwd !== "__ROOT__") {
    state.cwd = obj.cwd;
  }

  const ts = obj.timestamp || "";
  if (obj.type === "system" && obj.subtype === "compact_boundary") {
    return [makeCompactionEvent({ index: state.nextIndex++, ts, summaryText: "" })];
  }
  if (obj.isCompactSummary || obj.isVisibleInTranscriptOnly) {
    const summaryText = typeof obj.message?.content === "string" ? obj.message.content : "";
    return summaryText ? [makeCompactionEvent({ index: state.nextIndex++, ts, summaryText })] : [];
  }

  const msg = obj.message;
  if (!msg || typeof msg !== "object") return [];

  const events = [];
  const role = msg.role || obj.type;
  const content = msg.content;

  if (role === "user") {
    if (typeof content === "string") {
      events.push(...emitPromptIfNonEmpty(content, ts, state));
      return events;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_result" && block.tool_use_id) {
          const outText = typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((c) => c?.text || "").join("\n")
              : "";
          const exitCode = parseExitCodeFromOutput(outText, block.is_error === true);
          events.push(...completeShellCall(block.tool_use_id, outText, exitCode, ts, state, projectScripts));
        } else if (block.type === "text" && typeof block.text === "string") {
          events.push(...emitPromptIfNonEmpty(block.text, ts, state));
        }
      }
    }
    return events;
  }

  if (role === "assistant" && Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "thinking" && typeof block.thinking === "string") {
        events.push(...emitReasoningIfNonEmpty(block.thinking, ts, state));
      } else if (block.type === "text" && typeof block.text === "string") {
        events.push(...emitClaimIfNonEmpty(block.text, ts, state));
      } else if (block.type === "tool_use") {
        const name = String(block.name || "");
        const input = block.input || {};
        if (/^(?:Bash|Shell|Terminal)$/i.test(name)) {
          const callId = block.id || `claude_${state.nextIndex}`;
          state.pendingShellCalls[callId] = {
            command: String(input.command || input.cmd || ""),
            ts,
          };
        } else {
          const edits = emitToolUseEdit(name, input, ts, state);
          if (edits.length > 0) {
            events.push(...edits);
          } else if (input.file_path) {
            // Ensure path normalization consistency even for future edit tools
            cleanRootPlaceholder(input.file_path, state.cwd);
          }
        }
      }
    }
  } else if (role === "assistant" && typeof content === "string") {
    events.push(...emitClaimIfNonEmpty(content, ts, state));
  }

  return events;
}
