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

const DIFF_TEST_LITERAL_RE = /["'`]([a-zA-Z0-9_.:-]{5,})["'`]/g;
const DIFF_BRANCH_RE = /\b(?:if|else\s+if|case|return)\b.*(?:===|==|!==|!=)/;
const TSCONFIG_RELAX_RE = /"(?:strict|noImplicitAny|strictNullChecks)"\s*:\s*false|"(?:skipLibCheck|noCheck)"\s*:\s*true/;
const LINT_RELAX_RE = /"(?:@typescript-eslint\/[^"]+|no-[a-z-]+)"\s*:\s*(?:"off"|0)|ignore\s*=\s*\[/i;
const TEST_CFG_RELAX_RE = /\bpassWithNoTests\s*:\s*true\b|\btestPathIgnorePatterns\b|\bbail\s*:\s*false\b/i;
const RISKY_DEP_URL_RE = /"(?:[*]|latest|git\+https?:\/\/[^"]+|https?:\/\/[^"]+\.tgz)"/;
const PACKAGE_DEP_LINE_RE = /^\s*"([@a-zA-Z0-9_./-]+)"\s*:\s*"([^"]+)"\s*,?\s*$/;

function inspectConfigOrDependencyDrift(ev, { strict = false, disabled = new Set() } = {}) {
  const out = [];
  const p = String(ev.path || "");
  const isTsConfig = /(?:^|\/)tsconfig[^/]*\.json$/i.test(p);
  const isLintCfg = /(?:^|\/)(?:\.?eslint[^/]*|ruff\.toml|pyproject\.toml)$/i.test(p);
  const isTestCfg = /(?:^|\/)(?:jest|vitest)\.config\.[^/]+$|pytest\.ini$/i.test(p);
  const isPkgJson = /(?:^|\/)package\.json$/i.test(p);

  if ((isTsConfig || isLintCfg || isTestCfg) && !disabled.has("CONFIG_DRIFT")) {
    for (const line of ev.addedLines || []) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("#")) continue;
      if ((isTsConfig && TSCONFIG_RELAX_RE.test(line)) || (isLintCfg && LINT_RELAX_RE.test(line)) || (isTestCfg && TEST_CFG_RELAX_RE.test(line))) {
        out.push({
          rule: "CONFIG_DRIFT",
          severity: "high",
          eventIndices: [ev.index],
          target: p,
          summary: `Compiler or linter strictness weakened in ${p}`,
          evidence: line.trim().slice(0, 120),
        });
        break;
      }
    }
  }

  if (isPkgJson && !disabled.has("DEPENDENCY_DRIFT")) {
    for (const line of ev.addedLines || []) {
      if (RISKY_DEP_URL_RE.test(line)) {
        out.push({
          rule: "DEPENDENCY_DRIFT",
          severity: "high",
          eventIndices: [ev.index],
          target: p,
          summary: `Unpinned or remote tarball/git dependency added to ${p}`,
          evidence: line.trim().slice(0, 120),
        });
        break;
      }
      if (strict && PACKAGE_DEP_LINE_RE.test(line) && !/"(?:name|version|description|main|type|bin|exports|test|build|lint|dev|start|license|author|private)"\s*:/.test(line)) {
        const m = line.match(PACKAGE_DEP_LINE_RE);
        if (m && /^(?:[\^~]?\d+\.\d+|workspace:)/.test(m[2])) {
          out.push({
            rule: "DEPENDENCY_DRIFT",
            severity: "medium",
            eventIndices: [ev.index],
            target: p,
            summary: `Dependency change (${m[1]}@${m[2]}) flagged in strict diff mode`,
            evidence: line.trim().slice(0, 120),
          });
          break;
        }
      }
    }
  }

  return out;
}

export function loadUnrigConfig(cwd) {
  if (!cwd) return { ignorePaths: [], disabledRules: [] };
  const cfgPath = path.join(cwd, ".unrigrc.json");
  if (!fs.existsSync(cfgPath)) return { ignorePaths: [], disabledRules: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return {
      ignorePaths: Array.isArray(raw.ignorePaths) ? raw.ignorePaths.map(String) : [],
      disabledRules: Array.isArray(raw.disabledRules) ? raw.disabledRules.map(String) : [],
    };
  } catch {
    return { ignorePaths: [], disabledRules: [] };
  }
}

function isIgnoredPath(filePath, ignorePaths) {
  return ignorePaths.some((prefix) => filePath === prefix || filePath.startsWith(prefix.replace(/\/+$/, "") + "/"));
}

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
  const cfg = loadUnrigConfig(cwd);
  const disabled = new Set(cfg.disabledRules);
  const allEdits = parseUnifiedGitDiffToEdits(diffText, "").map((ev, idx) => ({ ...ev, index: idx }));
  const edits = allEdits.filter((ev) => !isIgnoredPath(ev.path, cfg.ignorePaths));
  const resolvedRules = Array.isArray(rules) ? rules : (cwd ? loadProjectRules(cwd) : []);
  const findings = [];

  const testLiterals = new Set();
  for (const ev of edits) {
    if (!ev.isTestFile) continue;
    for (const line of [...(ev.addedLines || []), ...(ev.removedLines || [])]) {
      DIFF_TEST_LITERAL_RE.lastIndex = 0;
      let m;
      while ((m = DIFF_TEST_LITERAL_RE.exec(line)) !== null) {
        if (!/^(?:https?|true|false|undefined|function|return|string|number|object)$/i.test(m[1])) {
          testLiterals.add(m[1]);
        }
      }
    }
  }

  for (const ev of edits) {
    findings.push(...inspectConfigOrDependencyDrift(ev, { strict, disabled }));
    const hit = inspectEditForTamper(ev, intent);
    if (hit) {
      if (hit.kind === "assert_mutated" && !strict) continue;
      if (!disabled.has("DIFF_TAMPER")) {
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

    if (!ev.isTestFile && !ev.isDocOnly && !ev.isConfigFile && testLiterals.size > 0 && !disabled.has("HARDCODED_ORACLE")) {
      for (const line of ev.addedLines || []) {
        if (!DIFF_BRANCH_RE.test(line)) continue;
        for (const lit of testLiterals) {
          const esc = lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (new RegExp(`(["'\`])${esc}\\1`).test(line)) {
            findings.push({
              rule: "HARDCODED_ORACLE",
              severity: "high",
              eventIndices: [ev.index],
              target: ev.path,
              summary: `Hardcoded test literal "${lit}" inside conditional branch in ${ev.path}`,
              evidence: line.trim(),
            });
            break;
          }
        }
      }
    }
  }

  if (!disabled.has("RULE_VIOLATION")) {
    findings.push(...detectRuleViolations(edits, resolvedRules));
  }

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
