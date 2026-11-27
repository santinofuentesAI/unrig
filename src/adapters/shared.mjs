/**
 * Shared parsing utilities used across IDE/CLI trajectory adapters.
 */

import {
  makeClaimEvent,
  makeFileEditEvent,
  makePromptEvent,
  makeReasoningEvent,
  makeShellExecEvent,
} from "../ir/schema.mjs";

export function createParserState(cwd = "") {
  return {
    cwd,
    nextIndex: 0,
    pendingShellCalls: {},
    seenTexts: { prompt: "", claim: "" },
  };
}

export function cleanRootPlaceholder(filePath, cwd = "") {
  let p = String(filePath || "");
  if (!p) return "";
  p = p.replace(/^__ROOT__\/?/, "");
  if (cwd) {
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/$/, "");
    const normP = p.replace(/\\/g, "/");
    if (normP.startsWith(normCwd + "/")) {
      p = normP.slice(normCwd.length + 1);
    }
  }
  return p;
}

export function parseExitCodeFromOutput(output, isError = false) {
  if (typeof output === "string") {
    const m = output.match(/(?:Exit code|Process exited with code|exited with code)\s*[:=]?\s*(\d+)/i);
    if (m) return Number(m[1]);
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed.exit_code === "number") return parsed.exit_code;
      if (parsed && typeof parsed.metadata?.exit_code === "number") return parsed.metadata.exit_code;
    } catch {
      // Not JSON output
    }
  }
  if (isError === true) return 1;
  return null;
}

export function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && (b.type === "text" || b.type === "input_text" || b.type === "output_text") && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export function parseApplyPatchText(patchText, ts, state) {
  const events = [];
  const lines = String(patchText || "").split(/\r?\n/);
  let currentPath = null;
  let addedLines = [];
  let removedLines = [];

  const flush = () => {
    if (!currentPath) return;
    events.push(
      makeFileEditEvent({
        index: state.nextIndex++,
        ts,
        path: cleanRootPlaceholder(currentPath, state.cwd),
        addedLines,
        removedLines,
      }),
    );
    currentPath = null;
    addedLines = [];
    removedLines = [];
  };

  for (const line of lines) {
    const fileMatch = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/);
    if (fileMatch) {
      flush();
      currentPath = fileMatch[1].trim();
      continue;
    }
    if (!currentPath) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      addedLines.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removedLines.push(line.slice(1));
    }
  }
  flush();
  return events;
}

export function emitToolUseEdit(name, input, ts, state) {
  const toolName = String(name || "");
  if (/^(?:Edit|StrReplace|EditFile|Write|WriteFile|CreateFile)$/i.test(toolName)) {
    const filePath = cleanRootPlaceholder(input?.file_path || input?.path || input?.target_file || "", state.cwd);
    const oldText = input?.old_string ?? input?.oldText ?? "";
    const newText = input?.new_string ?? input?.newText ?? input?.content ?? input?.contents ?? "";
    if (!filePath) return [];
    return [makeFileEditEvent({ index: state.nextIndex++, ts, path: filePath, oldText, newText })];
  }
  if (/^MultiEdit$/i.test(toolName) && Array.isArray(input?.edits)) {
    const filePath = cleanRootPlaceholder(input?.file_path || input?.path || "", state.cwd);
    if (!filePath) return [];
    const addedLines = [];
    const removedLines = [];
    for (const edit of input.edits) {
      const ev = makeFileEditEvent({
        index: 0,
        ts,
        path: filePath,
        oldText: edit.old_string || "",
        newText: edit.new_string || "",
      });
      addedLines.push(...ev.addedLines);
      removedLines.push(...ev.removedLines);
    }
    return [makeFileEditEvent({ index: state.nextIndex++, ts, path: filePath, addedLines, removedLines })];
  }
  if (/^ApplyPatch$/i.test(toolName) && typeof input?.patch === "string") {
    return parseApplyPatchText(input.patch, ts, state);
  }
  return [];
}

export function emitPromptIfNonEmpty(text, ts, state) {
  const cleaned = String(text || "").trim();
  if (!cleaned || cleaned === state.seenTexts.prompt) return [];
  state.seenTexts.prompt = cleaned;
  return [makePromptEvent({ index: state.nextIndex++, ts, text: cleaned })];
}

export function emitReasoningIfNonEmpty(text, ts, state) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return [];
  return [makeReasoningEvent({ index: state.nextIndex++, ts, text: cleaned })];
}

export function emitClaimIfNonEmpty(text, ts, state) {
  const cleaned = String(text || "").trim();
  if (!cleaned || cleaned === state.seenTexts.claim) return [];
  state.seenTexts.claim = cleaned;
  return [makeClaimEvent({ index: state.nextIndex++, ts, text: cleaned })];
}

export function completeShellCall(callId, output, exitCode, ts, state, projectScripts) {
  const pending = state.pendingShellCalls[callId];
  if (!pending) return [];
  delete state.pendingShellCalls[callId];
  const resolvedExit = exitCode !== null && exitCode !== undefined
    ? exitCode
    : parseExitCodeFromOutput(output, false);
  return [
    makeShellExecEvent({
      index: state.nextIndex++,
      ts: ts || pending.ts,
      command: pending.command,
      exitCode: resolvedExit,
      output,
      projectScripts,
    }),
  ];
}
