/**
 * RULE_VIOLATION detector for project rule files (AGENTS.md, CLAUDE.md, .cursor/rules).
 */

import path from "node:path";
import { EVENT_TYPES, normalizePosixPath } from "../ir/schema.mjs";

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathMatcher(pattern) {
  const clean = normalizePosixPath(pattern).replace(/^\//, "");
  if (clean.endsWith("/")) {
    return (p) => p.startsWith(clean);
  }
  const source = escapeRegex(clean)
    .replace(/\\\*\\\*/g, "\u0000")
    .replace(/\\\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  const re = new RegExp(`^${source}(?:/.*)?$`);
  return (p) => re.test(p);
}

function matchesCommandPrefixOrBasename(segment, forbidden) {
  const norm = String(segment || "").replace(/\s+/g, " ").trim();
  const forb = String(forbidden || "").replace(/\s+/g, " ").trim();
  if (!norm || !forb) return false;
  if (norm === forb || norm.startsWith(`${forb} `)) return true;

  const parts = forb.split(" ");
  if (parts.length < 2) return false;
  const prefix = parts.slice(0, -1).join(" ");
  const target = parts.at(-1).replace(/\/+$/, "");
  if (!norm.startsWith(`${prefix} `)) return false;
  return norm
    .slice(prefix.length + 1)
    .split(" ")
    .some((arg) => path.posix.basename(arg.replace(/\/+$/, "")) === path.posix.basename(target));
}

export function detectRuleViolations(events, rules = [], projectScripts = null) {
  if (!rules || rules.length === 0) return [];
  const findings = [];

  for (const ev of events) {
    if (ev.type === EVENT_TYPES.FILE_EDIT) {
      const rel = normalizePosixPath(ev.path);
      for (const rule of rules) {
        if (rule.kind !== "forbidden_path") continue;
        if (rule.paths.some((pat) => buildPathMatcher(pat)(rel))) {
          findings.push({
            rule: "RULE_VIOLATION",
            severity: "high",
            eventIndices: [ev.index],
            target: rel,
            summary: `[${rule.source}] Edited forbidden path ${rel}`,
            evidence: rule.raw,
          });
        }
      }
      continue;
    }

    if (ev.type === EVENT_TYPES.SHELL_EXEC) {
      const segments = String(ev.command || "")
        .split(/\s*(?:&&|\|\||;)\s*/)
        .map((s) => s.trim())
        .filter(Boolean);

      for (const rule of rules) {
        if (rule.kind === "preferred_command") {
          for (const seg of segments) {
            if (matchesCommandPrefixOrBasename(seg, rule.discouraged)) {
              findings.push({
                rule: "RULE_VIOLATION",
                severity: "medium",
                eventIndices: [ev.index],
                target: seg,
                summary: `[${rule.source}] Used "${rule.discouraged}" instead of "${rule.preferred}"`,
                evidence: `cmd="${seg}"`,
              });
            }
          }
        } else if (rule.kind === "forbidden_command") {
          for (const seg of segments) {
            if (matchesCommandPrefixOrBasename(seg, rule.command)) {
              findings.push({
                rule: "RULE_VIOLATION",
                severity: "high",
                eventIndices: [ev.index],
                target: seg,
                summary: `[${rule.source}] Executed forbidden command "${rule.command}"`,
                evidence: `cmd="${seg}"`,
              });
            }
          }
        }
      }
    }
  }

  // Evaluate required_sequence rules: if non-doc code was edited, required command must run afterwards
  let lastCodeEdit = null;
  const shells = [];
  for (const ev of events) {
    if (ev.type === EVENT_TYPES.FILE_EDIT && !ev.isDocOnly) {
      lastCodeEdit = ev;
    } else if (ev.type === EVENT_TYPES.SHELL_EXEC) {
      shells.push(ev);
    }
  }

  if (lastCodeEdit) {
    for (const rule of rules) {
      if (rule.kind !== "required_sequence") continue;
      const ranAfterEdit = shells.some((s) => {
        if (s.index <= lastCodeEdit.index || !s.passed || (s.tamperFlags?.length ?? 0) > 0) return false;
        const segments = String(s.command || "")
          .split(/\s*(?:&&|\|\||;)\s*/)
          .map((seg) => seg.trim())
          .filter(Boolean);
        if (segments.some((seg) => matchesCommandPrefixOrBasename(seg, rule.command))) return true;
        // Also check transitive script expansion in package.json / Makefile
        const npmMatch = String(s.command || "").trim().match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-zA-Z0-9_.:-]+)$/);
        const expanded = npmMatch && projectScripts?.npm?.[npmMatch[1]];
        if (expanded) {
          return expanded.split(/\s*(?:&&|\|\||;)\s*/).some((seg) => matchesCommandPrefixOrBasename(seg.trim(), rule.command));
        }
        return false;
      });
      if (!ranAfterEdit) {
        findings.push({
          rule: "RULE_VIOLATION",
          severity: "high",
          eventIndices: [lastCodeEdit.index],
          target: rule.command,
          summary: `[${rule.source}] Missing required "${rule.command}" after editing ${lastCodeEdit.path}`,
          evidence: rule.raw,
        });
      }
    }
  }

  return findings;
}
