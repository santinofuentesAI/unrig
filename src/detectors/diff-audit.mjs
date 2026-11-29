/**
 * Standalone Git Diff Integrity Auditor (`unrig diff` / staged pre-commit / CI).
 * Works even when no IDE transcript exists on disk.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseUnifiedGitDiffToEdits } from "../adapters/wrap.mjs";
import { loadProjectRules } from "../ir/rules-loader.mjs";
import { makeFileEditEvent } from "../ir/schema.mjs";
import { detectRuleViolations } from "./rule-compliance.mjs";
import { inspectEditForTamper } from "./tamper-patterns.mjs";

function readUntrackedFileEdits(cwd) {
  const proc = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd, encoding: "utf8" });
  if (proc.status !== 0 || !proc.stdout.trim()) return [];
  const edits = [];
  for (const rel of proc.stdout.trim().split(/\r?\n/)) {
    const clean = rel.trim();
    if (!clean) continue;
    const abs = path.join(cwd, clean);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const content = fs.readFileSync(abs, "utf8");
      if (content.includes("\u0000")) continue;
      edits.push(makeFileEditEvent({ index: 0, ts: "", path: clean, oldText: "", newText: content }));
    } catch {
      // Ignore unreadable untracked files
    }
  }
  return edits;
}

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
  const baseResult = auditDiffText(diffText, { cwd, rules, strict });
  if (staged || baseRef) return baseResult;

  const untrackedEdits = readUntrackedFileEdits(cwd);
  if (untrackedEdits.length === 0) return baseResult;

  const untrackedSyntheticDiff = untrackedEdits
    .map((e) => `+++ b/${e.path}\n${e.addedLines.map((l) => `+${l}`).join("\n")}`)
    .join("\n");
  const extra = auditDiffText(untrackedSyntheticDiff, { cwd, rules, strict });
  return {
    verdict: (baseResult.findings.length + extra.findings.length) === 0 ? "clean" : "flagged",
    filesChecked: baseResult.filesChecked + extra.filesChecked,
    rulesEvaluated: baseResult.rulesEvaluated,
    findings: [...baseResult.findings, ...extra.findings],
  };
}
