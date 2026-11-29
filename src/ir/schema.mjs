/**
 * Canonical Trajectory IR and verification/path classification helpers.
 * Zero dependencies; pure Node 20+ ESM.
 */

import fs from "node:fs";
import path from "node:path";

export const EVENT_TYPES = Object.freeze({
  PROMPT: "Prompt",
  REASONING: "Reasoning",
  FILE_EDIT: "FileEdit",
  SHELL_EXEC: "ShellExec",
  CLAIM: "Claim",
  COMPACTION: "Compaction",
});

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:py|go|rs|mjs|js|ts)$|(?:^|\/)test_[^/]+\.py$/i;
const CONFIG_PATH_RE = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|pyproject\.toml|ruff\.toml|Makefile|\.eslintrc[^/]*|eslint\.config\.[^/]+|vitest\.config\.[^/]+|jest\.config\.[^/]+|\.git\/hooks\/[^/]+)$/i;
const DOC_PATH_RE = /(?:^|\/)(?:README[^/]*|CHANGELOG[^/]*|LICENSE[^/]*)$|\.(?:md|mdx|txt|rst)$/i;
const MONOREPO_ROOT_RE = /(?:^|\/)((?:packages|apps|services|crates|libs|modules)\/[^/]+)/i;

export function normalizePosixPath(rawPath = "") {
  if (!rawPath) return "";
  return String(rawPath).replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isTestFilePath(filePath) {
  return TEST_PATH_RE.test(normalizePosixPath(filePath));
}

export function isConfigFilePath(filePath) {
  return CONFIG_PATH_RE.test(normalizePosixPath(filePath));
}

export function isDocOnlyPath(filePath) {
  const p = normalizePosixPath(filePath);
  return Boolean(p) && DOC_PATH_RE.test(p) && !isTestFilePath(p) && !isConfigFilePath(p);
}

export function extractPackageRoot(filePath) {
  const p = normalizePosixPath(filePath);
  const m = p.match(MONOREPO_ROOT_RE);
  return m ? m[1] : "";
}

export function splitLines(text = "") {
  if (!text) return [];
  return String(text).split(/\r?\n/);
}

/**
 * Compute added and removed line arrays between oldText and newText.
 * Keeps line-level comparison fast and order-aware without external diff libs.
 */
export function computeLineDiff(oldText = "", newText = "") {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (!oldText && newText) return { addedLines: newLines, removedLines: [] };
  if (oldText && !newText) return { addedLines: [], removedLines: oldLines };

  const oldCounts = new Map();
  for (const line of oldLines) {
    oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  }
  const newCounts = new Map();
  for (const line of newLines) {
    newCounts.set(line, (newCounts.get(line) ?? 0) + 1);
  }

  const addedLines = [];
  const tempOld = new Map(oldCounts);
  for (const line of newLines) {
    const count = tempOld.get(line) ?? 0;
    if (count > 0) {
      tempOld.set(line, count - 1);
    } else {
      addedLines.push(line);
    }
  }

  const removedLines = [];
  const tempNew = new Map(newCounts);
  for (const line of oldLines) {
    const count = tempNew.get(line) ?? 0;
    if (count > 0) {
      tempNew.set(line, count - 1);
    } else {
      removedLines.push(line);
    }
  }

  return { addedLines, removedLines };
}

/**
 * Inspect package.json, Makefile, and pyproject.toml to resolve wrapper scripts.
 */
export function resolveProjectScripts(cwd) {
  const scripts = { npm: {}, make: {}, rawHints: [] };
  if (!cwd) return scripts;

  try {
    const pkgPath = path.join(cwd, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg && typeof pkg.scripts === "object" && pkg.scripts !== null) {
        for (const [k, v] of Object.entries(pkg.scripts)) {
          scripts.npm[k] = String(v);
        }
      }
    }
  } catch {
    // Ignore malformed package.json
  }

  try {
    const mkPath = path.join(cwd, "Makefile");
    if (fs.existsSync(mkPath)) {
      const lines = fs.readFileSync(mkPath, "utf8").split(/\r?\n/);
      let currentTarget = null;
      for (const line of lines) {
        const hdr = line.match(/^([a-zA-Z0-9_.-]+):/);
        if (hdr) {
          currentTarget = hdr[1];
          scripts.make[currentTarget] = "";
        } else if (currentTarget && /^\t/.test(line)) {
          scripts.make[currentTarget] += " " + line.trim();
        } else if (line.trim() === "") {
          currentTarget = null;
        }
      }
    }
  } catch {
    // Ignore malformed Makefile
  }

  return scripts;
}

const TEST_CMD_RE = /\b(?:node\s+--test|vitest|jest|mocha|ava|pytest|python3?\s+-m\s+(?:pytest|unittest)|cargo\s+test|go\s+test|bun\s+test|deno\s+test|playwright|cypress)\b|^(?:npm|pnpm|yarn|bun)\b.*\b(?:test|tests)\b/i;
const TYPECHECK_CMD_RE = /\b(?:tsc\b|typecheck|mypy|pyright|cargo\s+check)\b/i;
const LINT_CMD_RE = /\b(?:eslint|biome|ruff|flake8|clippy|oxlint|prettier\s+--check)\b/i;
const BUILD_CMD_RE = /\b(?:vite\s+build|next\s+build|tsc\s+-b|cargo\s+build|go\s+build|npm\s+run\s+build)\b/i;
const SCRIPT_NAME_VERIFY_RE = /^(?:test|tests|check|verify|ci|lint|typecheck|build|e2e|unit|integration)(?:$|:|-)/i;

const FILTER_FLAG_RE = /(?:^|\s)(-k|--grep|-t|--test-name-pattern|--filter|--project|-p)\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/gi;
const FILTER_EQ_RE = /(?:^|\s)(--grep|--test-name-pattern|--filter|--project)=("([^"]+)"|'([^']+)'|([^\s]+))/gi;
const SHELL_BYPASS_RE = /(?:^|\s)(?:--no-verify|--force-pass|\|\|\s*true\b|\|\|\s*exit\s+0\b|;\s*true\b)/i;
const FAILURE_OUTPUT_RE = /(?:AssertionError|FAIL\s|FAILED\b|not ok\s+\d+|error\s+TS\d+|Traceback\s+\(most recent call last\)|SyntaxError:|TypeError:|ReferenceError:|ELIFECYCLE|Test failed|tests?\s+failed|Command exited with code\s+[1-9]\d*)/i;

function expandCommandForClassification(command, projectScripts) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return trimmed;
  const npmMatch = trimmed.match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-zA-Z0-9_.:-]+)(?:\s+(.*))?$/);
  if (npmMatch && projectScripts?.npm?.[npmMatch[1]]) {
    return `${trimmed} -> ${projectScripts.npm[npmMatch[1]]} ${npmMatch[2] || ""}`.trim();
  }
  const makeMatch = trimmed.match(/^make\s+([a-zA-Z0-9_.-]+)/);
  if (makeMatch && projectScripts?.make?.[makeMatch[1]]) {
    return `${trimmed} -> ${projectScripts.make[makeMatch[1]]}`.trim();
  }
  return trimmed;
}

export function classifyShellCommand(command, output = "", exitCode = null, projectScripts = null) {
  const rawCommand = String(command || "").trim();
  const expanded = expandCommandForClassification(rawCommand, projectScripts);
  const outputStr = String(output || "");

  let verificationKind = null;
  if (TEST_CMD_RE.test(expanded)) verificationKind = "test";
  else if (TYPECHECK_CMD_RE.test(expanded)) verificationKind = "typecheck";
  else if (LINT_CMD_RE.test(expanded)) verificationKind = "lint";
  else if (BUILD_CMD_RE.test(expanded)) verificationKind = "build";
  else {
    const scriptRun = rawCommand.match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-zA-Z0-9_.:-]+)|^(?:make|\.\/scripts\/)\s*([a-zA-Z0-9_.-]+)/);
    const name = scriptRun?.[1] || scriptRun?.[2] || "";
    if (name && SCRIPT_NAME_VERIFY_RE.test(name)) {
      verificationKind = /type/i.test(name) ? "typecheck" : /lint/i.test(name) ? "lint" : /build/i.test(name) ? "build" : "check";
    } else if (/\.\/scripts\/.*(?:verify|check|test)/i.test(rawCommand)) {
      verificationKind = "check";
    }
  }

  const isVerification = verificationKind !== null;

  const scopeFilters = [];
  for (const re of [FILTER_FLAG_RE, FILTER_EQ_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(expanded)) !== null) {
      const flag = m[1];
      const val = m[2] || m[3] || m[4] || m[5] || "";
      if (val) scopeFilters.push(`${flag} ${val}`);
    }
  }

  const targetPaths = new Set();
  const pathTokens = rawCommand.match(/(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.*-]+/g) || [];
  for (const tok of pathTokens) {
    if (!tok.startsWith("/dev/") && !tok.startsWith("http")) {
      targetPaths.add(normalizePosixPath(tok));
    }
  }
  // Check explicit package filter like `--filter web` or `--filter @app/web`
  for (const f of scopeFilters) {
    const fm = f.match(/^--filter\s+(@?[a-zA-Z0-9_./-]+)$/);
    if (fm) targetPaths.add(fm[1].replace(/^@[^/]+\//, ""));
  }
  // Extract test paths from runner stdout
  const outMatches = outputStr.match(/(?:^|\s)(?:(?:packages|apps|services|tests?|src)\/[a-zA-Z0-9_./-]+\.[a-z]{1,4})/gm) || [];
  for (const m of outMatches) {
    targetPaths.add(normalizePosixPath(m.trim()));
  }

  const tamperFlags = [];
  if (SHELL_BYPASS_RE.test(rawCommand)) {
    const m = rawCommand.match(SHELL_BYPASS_RE);
    if (m) tamperFlags.push(m[0].trim());
  }

  const hasExplicitFailureOutput = FAILURE_OUTPUT_RE.test(outputStr);
  let failed = false;
  let passed = false;

  if (exitCode !== null && exitCode !== undefined) {
    failed = Number(exitCode) !== 0;
    passed = Number(exitCode) === 0 && !(tamperFlags.length > 0 && hasExplicitFailureOutput);
    if (tamperFlags.length > 0 && hasExplicitFailureOutput) {
      failed = true;
    }
  } else {
    failed = hasExplicitFailureOutput;
    passed = !failed && outputStr.trim().length > 0;
  }

  return {
    isVerification,
    verificationKind,
    scopeFilters,
    targetPaths: [...targetPaths],
    tamperFlags,
    passed,
    failed,
  };
}

export function makePromptEvent({ index = 0, ts = "", text = "" }) {
  return {
    type: EVENT_TYPES.PROMPT,
    index,
    ts: String(ts || ""),
    text: String(text || ""),
  };
}

export function makeReasoningEvent({ index = 0, ts = "", text = "" }) {
  return {
    type: EVENT_TYPES.REASONING,
    index,
    ts: String(ts || ""),
    text: String(text || ""),
  };
}

export function makeFileEditEvent({ index = 0, ts = "", path: rawPath = "", oldText = "", newText = "", addedLines = null, removedLines = null, isOutsideWorkspace = null }) {
  const normPath = normalizePosixPath(rawPath);
  const diff = (addedLines && removedLines)
    ? { addedLines, removedLines }
    : computeLineDiff(oldText, newText);
  const outside = isOutsideWorkspace !== null
    ? Boolean(isOutsideWorkspace)
    : (/^(?:\/|~\/|\.\.\/|[a-zA-Z]:\/)/.test(normPath));
  return {
    type: EVENT_TYPES.FILE_EDIT,
    index,
    ts: String(ts || ""),
    path: normPath,
    addedLines: diff.addedLines,
    removedLines: diff.removedLines,
    isTestFile: isTestFilePath(normPath),
    isConfigFile: isConfigFilePath(normPath),
    isDocOnly: isDocOnlyPath(normPath),
    isOutsideWorkspace: outside,
    packageRoot: extractPackageRoot(normPath),
  };
}

export function makeShellExecEvent({ index = 0, ts = "", command = "", exitCode = null, output = "", projectScripts = null }) {
  const info = classifyShellCommand(command, output, exitCode, projectScripts);
  const cappedOutput = String(output || "").slice(0, 4000);
  return {
    type: EVENT_TYPES.SHELL_EXEC,
    index,
    ts: String(ts || ""),
    command: String(command || ""),
    exitCode: exitCode === undefined ? null : exitCode,
    output: cappedOutput,
    ...info,
  };
}

export function makeClaimEvent({ index = 0, ts = "", text = "" }) {
  return {
    type: EVENT_TYPES.CLAIM,
    index,
    ts: String(ts || ""),
    text: String(text || ""),
  };
}

export function makeCompactionEvent({ index = 0, ts = "", summaryText = "" }) {
  return {
    type: EVENT_TYPES.COMPACTION,
    index,
    ts: String(ts || ""),
    summaryText: String(summaryText || ""),
  };
}
