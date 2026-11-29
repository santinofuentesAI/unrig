/**
 * Auto-detect transcript formats and perform incremental IR loading + session discovery.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSessionState, readIncrementalLines, saveSessionState } from "../ir/cursor-cache.mjs";
import { EVENT_TYPES, makeFileEditEvent, makeShellExecEvent, resolveProjectScripts } from "../ir/schema.mjs";
import { parseClaudeLine } from "./claude.mjs";
import { parseCodexLine } from "./codex.mjs";
import { parseCursorLine } from "./cursor.mjs";
import { createParserState } from "./shared.mjs";

const IR_TYPE_SET = new Set(Object.values(EVENT_TYPES));

export function detectFormatFromLines(lines) {
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (IR_TYPE_SET.has(obj.type)) return "ir";
    if (obj.type === "session_meta" || obj.type === "response_item" || obj.type === "event_msg" || obj.type === "turn_context") {
      return "codex";
    }
    if (obj.type === "user" || obj.type === "assistant" || obj.type === "system") {
      return "claude";
    }
    if (obj.role === "user" || obj.role === "assistant" || obj.role === "tool") {
      return "cursor";
    }
  }
  return "unknown";
}

function parseIrLine(rawLine, state, projectScripts) {
  let obj;
  try {
    obj = JSON.parse(rawLine);
  } catch {
    return [];
  }
  if (!obj || !IR_TYPE_SET.has(obj.type)) return [];
  const index = state.nextIndex++;
  if (obj.type === EVENT_TYPES.FILE_EDIT && obj.isTestFile === undefined) {
    return [makeFileEditEvent({ ...obj, index })];
  }
  if (obj.type === EVENT_TYPES.SHELL_EXEC && obj.isVerification === undefined) {
    return [makeShellExecEvent({ ...obj, index, projectScripts })];
  }
  return [{ ...obj, index }];
}

function selectLineParser(format) {
  switch (format) {
    case "claude":
      return parseClaudeLine;
    case "cursor":
      return parseCursorLine;
    case "codex":
      return parseCodexLine;
    case "ir":
      return parseIrLine;
    default:
      return null;
  }
}

export function loadSessionIncremental({ filePath, cwd = process.cwd(), useCache = true }) {
  const startedNs = process.hrtime.bigint();
  const absPath = path.resolve(filePath);
  const projectScripts = resolveProjectScripts(cwd);

  let state = useCache ? loadSessionState(cwd, absPath) : null;
  let byteOffset = state?.byteOffset ?? 0;

  const { lines, nextOffset, reset, headBytes, headHash } = readIncrementalLines(
    absPath,
    byteOffset,
    state?.headHash || "",
    state?.headBytes || 0,
  );
  if (reset || !state) {
    state = {
      filePath: absPath,
      byteOffset: 0,
      headBytes: 0,
      headHash: "",
      format: "unknown",
      events: [],
      parserState: createParserState(cwd),
      interventions: {},
    };
  }

  state.headBytes = headBytes;
  state.headHash = headHash;

  if (state.format === "unknown" && lines.length > 0) {
    state.format = detectFormatFromLines(lines);
  }

  const lineParser = selectLineParser(state.format);
  if (lineParser && lines.length > 0) {
    for (const line of lines) {
      const emitted = lineParser(line, state.parserState, projectScripts);
      if (emitted.length > 0) {
        state.events.push(...emitted);
      }
    }
  }

  state.byteOffset = nextOffset;
  if (useCache) {
    saveSessionState(cwd, absPath, state);
  }

  const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1e6;
  return {
    format: state.format,
    events: state.events,
    elapsedMs,
    incrementalLines: lines.length,
    incrementalBytes: reset ? nextOffset : Math.max(0, nextOffset - byteOffset),
    state,
  };
}

function collectJsonlFiles(dir, out = [], depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectJsonlFiles(full, out, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

function readHeadUtf8(filePath, maxBytes = 2048) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function discoverSessions(cwd = process.cwd()) {
  const absCwd = path.resolve(cwd);
  const home = os.homedir();
  const candidates = [];

  const wrapped = path.join(absCwd, ".unrig", "wrapped.jsonl");
  if (fs.existsSync(wrapped)) candidates.push(wrapped);

  const claudeRoot = path.join(home, ".claude", "projects");
  const slug = absCwd.replace(/[/\\]/g, "-");
  if (fs.existsSync(claudeRoot)) {
    for (const ent of fs.readdirSync(claudeRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && (ent.name === slug || ent.name.endsWith(path.basename(absCwd)))) {
        collectJsonlFiles(path.join(claudeRoot, ent.name), candidates, 0);
      }
    }
  }

  const codexSessions = path.join(home, ".codex", "sessions");
  for (const file of collectJsonlFiles(codexSessions, [], 0)) {
    try {
      const head = readHeadUtf8(file, 2048);
      if (head.includes(absCwd)) candidates.push(file);
    } catch {
      // Ignore unreadable file
    }
  }

  const cursorProjects = path.join(home, ".cursor", "projects");
  for (const file of collectJsonlFiles(cursorProjects, [], 0)) {
    try {
      const head = readHeadUtf8(file, 2048);
      if (head.includes(absCwd) || file.includes(path.basename(absCwd))) {
        candidates.push(file);
      }
    } catch {
      // Ignore unreadable file
    }
  }

  return [...new Set(candidates)];
}
