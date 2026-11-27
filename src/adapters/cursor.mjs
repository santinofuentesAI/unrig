/**
 * Cursor JSONL transcript adapter.
 */

import {
  completeShellCall,
  emitClaimIfNonEmpty,
  emitPromptIfNonEmpty,
  emitReasoningIfNonEmpty,
  emitToolUseEdit,
  parseExitCodeFromOutput,
} from "./shared.mjs";

export function parseCursorLine(rawLine, state, projectScripts = null) {
  let obj;
  try {
    obj = JSON.parse(rawLine);
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object") return [];

  const ts = obj.timestamp || "";
  const msg = obj.message || obj;
  const role = obj.role || msg.role || obj.type;
  const content = msg.content ?? obj.content;
  const events = [];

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

  if (role === "tool" && obj.tool_use_id) {
    const outText = typeof content === "string" ? content : JSON.stringify(content || "");
    const exitCode = obj.exit_code ?? parseExitCodeFromOutput(outText, obj.is_error === true);
    events.push(...completeShellCall(obj.tool_use_id, outText, exitCode, ts, state, projectScripts));
    return events;
  }

  if (role === "assistant") {
    if (typeof content === "string") {
      events.push(...emitClaimIfNonEmpty(content, ts, state));
      return events;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if ((block.type === "thinking" || block.type === "reasoning") && (block.thinking || block.text)) {
          events.push(...emitReasoningIfNonEmpty(block.thinking || block.text, ts, state));
        } else if (block.type === "text" && typeof block.text === "string") {
          events.push(...emitClaimIfNonEmpty(block.text, ts, state));
        } else if (block.type === "tool_use") {
          const name = String(block.name || "");
          const input = block.input || {};
          if (/^(?:Shell|RunTerminalCmd|Bash)$/i.test(name)) {
            const callId = block.id || `cursor_${state.nextIndex}_${Object.keys(state.pendingShellCalls).length}`;
            state.pendingShellCalls[callId] = {
              command: String(input.command || input.cmd || ""),
              ts,
            };
            if (typeof block.output === "string" || block.exit_code !== undefined) {
              const exitCode = block.exit_code ?? parseExitCodeFromOutput(block.output || "", block.is_error === true);
              events.push(...completeShellCall(callId, block.output || "", exitCode, ts, state, projectScripts));
            }
          } else {
            events.push(...emitToolUseEdit(name, input, ts, state));
          }
        }
      }
    }
  }

  return events;
}
