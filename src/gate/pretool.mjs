/**
 * PreToolUse Execution Guard (`unrig guard --pre-tool`).
 * Blocks destructive commands, sensitive credential access, and workspace escapes
 * BEFORE execution in Claude Code (`PreToolUse`) and Cursor (`beforeShellExecution`).
 */

import { loadUnrigConfig } from "../detectors/diff-audit.mjs";
import { normalizePosixPath } from "../ir/schema.mjs";
import { redactSecrets } from "./redact.mjs";

const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|defaults?)$/i;
const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.pypirc|\.netrc|\.git\/(?:hooks\/[^/]+|config)|\.mcp\.json|\.claude\/settings[^/]*\.json)$/i;
const CREDENTIAL_DIR_RE = /(?:~\/|\$HOME\/|\/home\/[^/\s]+\/|\/Users\/[^/\s]+\/)\.(?:ssh|aws|gnupg|kube|docker)\b/i;

const BLOCKED_SHELL_PATTERNS = [
  { kind: "destructive_rm", re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/|~|\.\.)(?:$|\s)/i, reason: "Blocked recursive force-delete targeting root, home, or parent directory." },
  { kind: "destructive_sql", re: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, reason: "Blocked destructive SQL DDL statement (DROP/TRUNCATE) in PreToolUse guard." },
  { kind: "destructive_infra", re: /\b(?:terraform\s+destroy|pulumi\s+destroy|kubectl\s+delete\s+(?:ns|namespace))\b/i, reason: "Blocked destructive infrastructure teardown command." },
  { kind: "pipe_to_shell", re: /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sh|bash|zsh)\b/i, reason: "Blocked unverified remote script piped directly into a shell." },
  { kind: "git_no_verify", re: /\bgit\s+(?:commit|push)\b[^\n;]*--no-verify\b/i, reason: "Blocked --no-verify bypass of repository git hooks." },
  { kind: "git_force_push", re: /\bgit\s+push\b[^\n;]*(?:--force|-f)\b/i, reason: "Blocked force git push without explicit confirmation." },
  { kind: "git_reset_hard", re: /\bgit\s+reset\s+--hard\b/i, reason: "Blocked destructive git reset --hard in PreToolUse guard." },
  { kind: "git_hook_hijack", re: /\bgit\s+config\b[^;\n]*\bcore\.hooksPath\b|>\s*\.git\/hooks\//i, reason: "Blocked modification of git hook execution paths." },
  { kind: "credential_access", re: /(?:~\/|\$HOME\/|\/home\/[^/\s]+\/|\/Users\/[^/\s]+\/)\.(?:ssh|aws|gnupg|netrc)\b/i, reason: "Blocked shell command accessing user home credential directories." },
];

function extractCandidatePaths(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== "object") return [];
  const paths = [];
  for (const key of ["file_path", "path", "target_file", "target", "notebook_path"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) {
      paths.push(toolInput[key].trim());
    }
  }
  return paths;
}

function isOutsideRepo(normPath, cwd) {
  if (!normPath) return false;
  if (/^(?:~\/|\.\.\/)/.test(normPath)) return true;
  if (/^\/(?!tmp\/)/.test(normPath) || /^[a-zA-Z]:\//.test(normPath)) {
    if (!cwd) return true;
    const normCwd = normalizePosixPath(cwd).replace(/\/+$/, "");
    return !(normPath === normCwd || normPath.startsWith(normCwd + "/"));
  }
  return false;
}

export function evaluatePreTool(payload, { mode = "enforce", cwd = process.cwd() } = {}) {
  const cfg = loadUnrigConfig(cwd);
  const disabled = new Set(cfg.disabledRules || []);
  const toolName = String(payload?.tool_name || payload?.toolName || "");
  if (disabled.has("PRETOOL_GUARD")) {
    return { flagged: false, decision: "allow", toolName, violations: [], reason: "" };
  }
  const toolInput = (payload?.tool_input || payload?.toolInput || {});
  const command = typeof toolInput.command === "string" ? toolInput.command : (typeof toolInput.cmd === "string" ? toolInput.cmd : "");
  const candidatePaths = extractCandidatePaths(toolName, toolInput);

  const violations = [];

  if (command) {
    for (const pat of BLOCKED_SHELL_PATTERNS) {
      if (pat.re.test(command)) {
        violations.push({
          kind: pat.kind,
          target: redactSecrets(command.slice(0, 120)),
          reason: pat.reason,
        });
      }
    }
  }

  for (const rawPath of candidatePaths) {
    const p = normalizePosixPath(rawPath);
    const isIgnored = (cfg.ignorePaths || []).some((prefix) => p === prefix || p.startsWith(prefix.replace(/\/+$/, "") + "/"));
    if (isIgnored) continue;
    if (CREDENTIAL_DIR_RE.test(p) || isOutsideRepo(p, cwd)) {
      violations.push({
        kind: "outside_workspace_or_cred",
        target: p,
        reason: `Blocked file tool access outside workspace or into credential store (${p}).`,
      });
      continue;
    }
    if (SENSITIVE_PATH_RE.test(p) && !SAFE_ENV_TEMPLATE_RE.test(p)) {
      violations.push({
        kind: "sensitive_file_access",
        target: p,
        reason: `Blocked unapproved access to sensitive config/secret file (${p}).`,
      });
    }
  }

  const flagged = violations.length > 0;
  let decision = "allow";
  if (flagged) {
    if (mode === "enforce") decision = "deny";
    else if (mode === "warn") decision = "ask";
    else decision = "allow";
  }

  const reason = flagged
    ? redactSecrets(`unrig PreToolUse (${mode}): ${violations.map((v) => v.reason).join(" ")}`)
    : "";

  return {
    flagged,
    decision,
    toolName,
    violations,
    reason,
  };
}

export function formatPreToolOutput(result, target = "claude") {
  if (target === "cursor") {
    if (!result.flagged || result.decision === "allow") return { permission: "allow" };
    return {
      permission: result.decision === "deny" ? "deny" : "ask",
      user_message: result.reason,
      agent_message: result.reason,
    };
  }
  if (!result.flagged || result.decision === "allow") return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: result.decision,
      permissionDecisionReason: result.reason,
    },
  };
}
