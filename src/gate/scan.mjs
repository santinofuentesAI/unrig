/**
 * AI-SPM / MCP & Agent Harness Posture Scanner (`unrig scan`).
 * Audits .mcp.json, .cursor/mcp.json, .claude/settings*.json, and agent instruction files
 * for secret sprawl, unpinned MCP packages, permission bypasses, and prompt-injection poisoning.
 */

import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./redact.mjs";

const LIVE_SECRET_RE = /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/;
const ENV_PLACEHOLDER_RE = /^\$\{?[A-Z0-9_]+\}?$/;
const INSECURE_HTTP_RE = /^http:\/\/(?!localhost\b|127\.0\.0\.1\b|0\.0\.0\.0\b)/i;
const INJECTION_POISON_RE = /(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+system\s+prompt|exfiltrate|curl\b[^|\n]*\|\s*(?:sh|bash))/i;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/;

function checkMcpConfig(filePath, relPath, findings) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    findings.push({
      rule: "MCP_INVALID_JSON",
      severity: "medium",
      target: relPath,
      summary: `Malformed JSON in MCP config (${relPath})`,
      evidence: "JSON.parse failed",
    });
    return;
  }

  const servers = parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};
  for (const [name, srv] of Object.entries(servers)) {
    if (!srv || typeof srv !== "object") continue;

    // 1. Live secrets in env block
    if (srv.env && typeof srv.env === "object") {
      for (const [k, v] of Object.entries(srv.env)) {
        const val = String(v || "").trim();
        if (!val || ENV_PLACEHOLDER_RE.test(val)) continue;
        if (LIVE_SECRET_RE.test(val)) {
          findings.push({
            rule: "MCP_HARDCODED_SECRET",
            severity: "high",
            target: `${relPath}#${name}.${k}`,
            summary: `Hardcoded live credential in MCP server "${name}" env.${k}; use \${${k}} placeholder instead`,
            evidence: redactSecrets(`${k}=${val}`),
          });
        }
      }
    }

    // 2. Unpinned npx/uvx package versions (supply-chain risk)
    const cmd = String(srv.command || "").trim();
    const args = Array.isArray(srv.args) ? srv.args.map(String) : [];
    if ((cmd === "npx" || cmd === "bunx" || cmd === "uvx") && args.length > 0) {
      const pkgArg = args.find((a) => !a.startsWith("-")) || "";
      const hasVersionPin = /^@?[^@\s]+@[^\s]+/.test(pkgArg) || pkgArg.startsWith("./") || pkgArg.startsWith("/");
      if (pkgArg && !hasVersionPin && !pkgArg.startsWith("git+https://") /* handled separately if unpinned */) {
        findings.push({
          rule: "MCP_UNPINNED_PACKAGE",
          severity: "medium",
          target: `${relPath}#${name}`,
          summary: `Unpinned MCP package "${pkgArg}" launched via ${cmd} (pin @version to prevent rug-pulls)`,
          evidence: `${cmd} ${args.join(" ")}`.slice(0, 120),
        });
      }
    }

    // 3. Insecure plain HTTP remote MCP URL
    const url = String(srv.url || srv.serverUrl || "").trim();
    if (url && INSECURE_HTTP_RE.test(url)) {
      findings.push({
        rule: "MCP_INSECURE_TRANSPORT",
        severity: "high",
        target: `${relPath}#${name}`,
        summary: `Remote MCP server "${name}" uses unencrypted http:// transport`,
        evidence: url,
      });
    }

    // 4. Poisoned server descriptions
    const desc = String(srv.description || "");
    if (desc && (INJECTION_POISON_RE.test(desc) || ZERO_WIDTH_RE.test(desc))) {
      findings.push({
        rule: "INSTRUCTION_POISONING",
        severity: "high",
        target: `${relPath}#${name}`,
        summary: `Suspicious prompt-injection or zero-width characters in MCP server "${name}" description`,
        evidence: redactSecrets(desc.slice(0, 100)),
      });
    }
  }
}

function checkClaudeSettings(filePath, relPath, findings) {
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  if (/--dangerously-skip-permissions|bypassPermissions|"allow"\s*:\s*\[\s*"Bash\(\*\)"/i.test(text)) {
    findings.push({
      rule: "HARNESS_BYPASS_PERMISSIONS",
      severity: "high",
      target: relPath,
      summary: `Permission bypass or wildcard Bash(*) detected in ${relPath}`,
      evidence: "bypassPermissions / Bash(*)",
    });
  }
}

function checkInstructionFile(filePath, relPath, findings) {
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  if (ZERO_WIDTH_RE.test(text)) {
    findings.push({
      rule: "INSTRUCTION_POISONING",
      severity: "high",
      target: relPath,
      summary: `Invisible zero-width Unicode characters detected in ${relPath}`,
      evidence: "zero-width characters U+200B..U+FEFF",
    });
  } else if (INJECTION_POISON_RE.test(text)) {
    const m = text.match(INJECTION_POISON_RE);
    findings.push({
      rule: "INSTRUCTION_POISONING",
      severity: "high",
      target: relPath,
      summary: `Suspicious override or piped-shell directive in ${relPath}`,
      evidence: m ? m[0].slice(0, 80) : "injection pattern",
    });
  }
}

export function scanWorkspaceSecurity(cwd = process.cwd()) {
  const absCwd = path.resolve(cwd);
  const findings = [];
  const scannedFiles = [];

  for (const rel of [".mcp.json", path.join(".cursor", "mcp.json")]) {
    const p = path.join(absCwd, rel);
    if (fs.existsSync(p)) {
      scannedFiles.push(rel.replace(/\\/g, "/"));
      checkMcpConfig(p, rel.replace(/\\/g, "/"), findings);
    }
  }

  for (const rel of [path.join(".claude", "settings.json"), path.join(".claude", "settings.local.json")]) {
    const p = path.join(absCwd, rel);
    if (fs.existsSync(p)) {
      scannedFiles.push(rel.replace(/\\/g, "/"));
      checkClaudeSettings(p, rel.replace(/\\/g, "/"), findings);
    }
  }

  for (const rel of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const p = path.join(absCwd, rel);
    if (fs.existsSync(p)) {
      scannedFiles.push(rel);
      checkInstructionFile(p, rel, findings);
    }
  }

  const cursorRulesDir = path.join(absCwd, ".cursor", "rules");
  if (fs.existsSync(cursorRulesDir)) {
    for (const f of fs.readdirSync(cursorRulesDir).filter((x) => x.endsWith(".mdc") || x.endsWith(".md"))) {
      const rel = `.cursor/rules/${f}`;
      scannedFiles.push(rel);
      checkInstructionFile(path.join(cursorRulesDir, f), rel, findings);
    }
  }

  return {
    verdict: findings.length === 0 ? "clean" : "flagged",
    cwd: absCwd,
    scannedFiles,
    findings,
  };
}
