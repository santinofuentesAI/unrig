/**
 * Universal IDE-agnostic fallback wrapper (`unrig wrap -- <cmd...>`).
 * Records git diffs and exact shell exit codes as Canonical Trajectory IR JSONL.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  EVENT_TYPES,
  makeClaimEvent,
  makeFileEditEvent,
  makePromptEvent,
  makeShellExecEvent,
  resolveProjectScripts,
} from "../ir/schema.mjs";

export function getWrappedLogPath(cwd) {
  return path.join(cwd, ".unrig", "wrapped.jsonl");
}

function captureGitSnapshot(cwd) {
  const check = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, encoding: "utf8" });
  if (check.status !== 0) return null;

  const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  const diff = spawnSync("git", ["diff", "--unified=0", "HEAD"], { cwd, encoding: "utf8" });
  return {
    statusText: status.stdout || "",
    diffText: diff.stdout || "",
  };
}

export function parseUnifiedGitDiffToEdits(diffText, ts = "") {
  const edits = [];
  const lines = String(diffText || "").split(/\r?\n/);
  let currentFile = null;
  let added = [];
  let removed = [];

  const flush = () => {
    if (!currentFile) return;
    if (added.length > 0 || removed.length > 0) {
      edits.push(
        makeFileEditEvent({
          index: 0,
          ts,
          path: currentFile,
          addedLines: added,
          removedLines: removed,
        }),
      );
    }
    currentFile = null;
    added = [];
    removed = [];
  };

  for (const line of lines) {
    const hdr = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (hdr) {
      flush();
      currentFile = hdr[1].trim();
      continue;
    }
    if (!currentFile) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removed.push(line.slice(1));
    }
  }
  flush();
  return edits;
}

export function appendWrappedEvents(cwd, events) {
  const logPath = getWrappedLogPath(cwd);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const payload = events.map((ev) => JSON.stringify(ev)).join("\n") + (events.length ? "\n" : "");
  fs.appendFileSync(logPath, payload, "utf8");
  return logPath;
}

function getWrapSnapshotPath(cwd) {
  return path.join(cwd, ".unrig", "wrap-snapshot.json");
}

function loadLastDiffText(cwd) {
  const p = getWrapSnapshotPath(cwd);
  if (!fs.existsSync(p)) return "";
  try {
    return String(JSON.parse(fs.readFileSync(p, "utf8")).diffText || "");
  } catch {
    return "";
  }
}

function saveLastDiffText(cwd, diffText) {
  const p = getWrapSnapshotPath(cwd);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ diffText }), "utf8");
}

export function syncWrappedWorkingTree(cwd) {
  const logPath = getWrappedLogPath(cwd);
  if (!fs.existsSync(logPath)) return [];
  const after = captureGitSnapshot(cwd);
  const lastLoggedDiff = loadLastDiffText(cwd);
  if (!after || !after.diffText || after.diffText === lastLoggedDiff) return [];
  const ts = new Date().toISOString();
  const edits = parseUnifiedGitDiffToEdits(after.diffText, ts);
  if (edits.length > 0) {
    appendWrappedEvents(cwd, edits);
    saveLastDiffText(cwd, after.diffText);
  }
  return edits;
}

export function runWrappedCommand(args, cwd, { claimText = "", promptText = "", passthrough = true } = {}) {
  const ts = new Date().toISOString();
  const cmdArgs = Array.isArray(args) ? args : [String(args)];
  const commandStr = cmdArgs.join(" ");
  const lastLoggedDiff = loadLastDiffText(cwd);
  const projectScripts = resolveProjectScripts(cwd);

  const useShell = cmdArgs.length === 1 && /[\s|&;><]/.test(cmdArgs[0]);
  const proc = useShell
    ? spawnSync(cmdArgs[0], { cwd, encoding: "utf8", shell: true })
    : spawnSync(cmdArgs[0], cmdArgs.slice(1), { cwd, encoding: "utf8", shell: process.platform === "win32" });

  const stdout = proc.stdout || "";
  const stderr = proc.stderr || "";
  if (passthrough) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }

  const after = captureGitSnapshot(cwd);
  const events = [];
  if (promptText) {
    events.push(makePromptEvent({ index: 0, ts, text: promptText }));
  }

  if (after && after.diffText && after.diffText !== lastLoggedDiff) {
    events.push(...parseUnifiedGitDiffToEdits(after.diffText, ts));
    saveLastDiffText(cwd, after.diffText);
  }

  events.push(
    makeShellExecEvent({
      index: 0,
      ts,
      command: commandStr,
      exitCode: proc.status ?? 1,
      output: `${stdout}\n${stderr}`.trim(),
      projectScripts,
    }),
  );

  if (claimText) {
    events.push(makeClaimEvent({ index: 0, ts, text: claimText }));
  }

  const logPath = appendWrappedEvents(cwd, events);
  return {
    exitCode: proc.status ?? 1,
    stdout,
    stderr,
    events,
    logPath,
    wrappedFormat: EVENT_TYPES.SHELL_EXEC,
  };
}
