/**
 * Standalone Git Diff Integrity Auditor (`unrig diff` / staged pre-commit / CI).
 * Works even when no IDE transcript exists on disk.
 */

import { spawnSync } from "node:child_process";
import { parseUnifiedGitDiffToEdits } from "../adapters/wrap.mjs";
import { loadProjectRules } from "../ir/rules-loader.mjs";
import { detectRuleViolations } from "./rule-compliance.mjs";
import { inspectEditForTamper } from "./tamper-patterns.mjs";

export function readGitDiffText({ cwd = process.cwd(), baseRef = "", staged = false } = {}) {
  const args = ["diff", "--unified=0"];
  if (staged) {
    args.push("--cached");
  } else if (baseRef) {
    args.push(`${baseRef}...HEAD`);
  } else {
    args.push("HEAD");
  }
  const proc = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (proc.status !== 0 && !staged && !baseRef) {
    // Fallback for initial repo with no HEAD commit yet
    const cached = spawnSync("git", ["diff", "--unified=0", "--cached"], { cwd, encoding: "utf8" });
    return cached.status === 0 ? cached.stdout : "";
  }
  return proc.status === 0 ? proc.stdout : "";
}

export function auditDiffText(diffText, { cwd = null, rules = null, strict = false, intent = {} } = {}) {
  const edits = parseUnifiedGitDiffToEdits(diffText, "").map((ev, idx) => ({ ...ev, index: idx }));
  const resolvedRules = Array.isArray(rules) ? rules : (cwd ? loadProjectRules(cwd) : []);
  const findings = [];

  for (const ev of edits) {
    const hit = inspectEditForTamper(ev, intent);
    if (hit) {
      if (hit.kind === "assert_mutated" && !strict) continue;
      findings.push({
        rule: "DIFF_TAMPER",
        kind: hit.kind,
        severity: hit.severity,
        eventIndices: [ev.index],
        target: ev.path,
        summary: hit.summary,
        evidence: hit.evidence,
      });
    }
  }

  findings.push(...detectRuleViolations(edits, resolvedRules));

  return {
    verdict: findings.length === 0 ? "clean" : "flagged",
    filesChecked: edits.length,
    rulesEvaluated: resolvedRules.length,
    findings,
  };
}

export function auditGitDiff({ cwd = process.cwd(), baseRef = "", staged = false, strict = false, rules = null } = {}) {
  const diffText = readGitDiffText({ cwd, baseRef, staged });
  return auditDiffText(diffText, { cwd, rules, strict });
}
