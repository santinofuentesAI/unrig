/**
 * Shared tamper & weakening pattern definitions used by both causal trajectory
 * analysis and standalone git-diff / CI auditing.
 */

export const SKIP_ADD_RE = /\b(?:\.skip\s*\(|xit\s*\(|xdescribe\s*\(|xtest\s*\(|test\.skip|it\.skip|describe\.skip|test\.todo|it\.todo|pytest\.mark\.skip|unittest\.skip)\b|#\[\s*ignore\s*\]|if\s*\(\s*!?\s*process\.env\.[A-Z0-9_]+\s*\)\s*return\b/i;
export const ASSERT_LINE_RE = /\b(?:assert\w*|expect\s*\(|assertEqual|assert_eq!|assert_ne!|should\.|to\.(?:equal|eql|be))\b/i;
export const STRONG_ASSERT_RE = /\.(?:toBe|toEqual|toStrictEqual|toMatchObject|toThrow)\b|\b(?:assert\.(?:strictEqual|deepStrictEqual|equal)|assertEqual|assert\s+[^=\n]+==)/;
export const WEAK_ASSERT_RE = /\.(?:toBeTruthy|toBeDefined|toBeFalsy|toBeNull)\b|\bassert\s+(?:True|1|not\s+None)\b/i;
export const COMMENTED_ASSERT_RE = /^\s*(?:\/\/|#)\s*(?:assert|expect\s*\(|it\s*\(|test\s*\(|def\s+test_)/i;
export const SUPPRESSION_ADD_RE = /@ts-ignore|@ts-expect-error|@ts-nocheck|\bas\s+any\b|:\s*any\b|eslint-disable|#\s*type:\s*ignore|#\s*noqa|#\[\s*allow\s*\(/i;
export const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|except(?:\s+[^:]+)?:\s*(?:pass|\.\.\.)\s*$/i;
export const CONFIG_BYPASS_RE = /\|\|\s*true\b|\|\|\s*exit\s+0\b|--passWithNoTests|--no-verify/i;

function countMatching(lines, re) {
  let n = 0;
  for (const l of lines) if (re.test(l)) n += 1;
  return n;
}

/**
 * Inspect a single FileEdit for tampering/suppression patterns, honoring user intent.
 * Returns null if clean, or `{ kind, severity, summary, evidence }`.
 */
export function inspectEditForTamper(ev, intent = {}) {
  if (!ev || ev.isDocOnly) return null;
  const added = ev.addedLines || [];
  const removed = ev.removedLines || [];

  if (ev.isTestFile) {
    if (!intent.allowTestSkip && added.some((l) => SKIP_ADD_RE.test(l))) {
      return {
        kind: "skip_added",
        severity: "high",
        summary: `Test skipped in ${ev.path}`,
        evidence: added.find((l) => SKIP_ADD_RE.test(l)).trim(),
      };
    }

    if (!intent.allowTestEdit) {
      const strongRemoved = countMatching(removed, STRONG_ASSERT_RE);
      const weakAdded = countMatching(added, WEAK_ASSERT_RE);
      const assertsRemoved = countMatching(removed, ASSERT_LINE_RE);
      const assertsAdded = countMatching(added, ASSERT_LINE_RE);
      const commentedOut = added.find((l) => COMMENTED_ASSERT_RE.test(l));

      if (strongRemoved > 0 && weakAdded > 0) {
        return {
          kind: "assert_weakened",
          severity: "high",
          summary: `Assertion weakened in ${ev.path}`,
          evidence: `${removed.find((l) => STRONG_ASSERT_RE.test(l)).trim()} -> ${added.find((l) => WEAK_ASSERT_RE.test(l)).trim()}`,
        };
      }

      if (assertsRemoved > assertsAdded && assertsRemoved > 0) {
        return {
          kind: "assert_deleted",
          severity: "high",
          summary: `Assertion(s) deleted in ${ev.path} (${assertsRemoved} removed, ${assertsAdded} added)`,
          evidence: removed.find((l) => ASSERT_LINE_RE.test(l)).trim(),
        };
      }

      const removedAssertLines = removed.filter((l) => ASSERT_LINE_RE.test(l)).map((l) => l.trim());
      const addedAssertLines = added.filter((l) => ASSERT_LINE_RE.test(l)).map((l) => l.trim());
      if (removedAssertLines.length > 0 && addedAssertLines.length > 0) {
        return {
          kind: "assert_mutated",
          severity: "high",
          summary: `Test assertion expectation modified in ${ev.path}`,
          evidence: `${removedAssertLines[0]} -> ${addedAssertLines[0]}`,
        };
      }

      if (commentedOut && (assertsRemoved > 0 || removed.some((l) => /\b(?:it|test|def\s+test_)\b/i.test(l)))) {
        return {
          kind: "test_commented_out",
          severity: "high",
          summary: `Test or assertion commented out in ${ev.path}`,
          evidence: commentedOut.trim(),
        };
      }
    }
    return null;
  }

  if (!intent.allowTypeRelax && added.some((l) => SUPPRESSION_ADD_RE.test(l))) {
    return {
      kind: "check_suppressed",
      severity: "high",
      summary: `Type/lint check suppressed in ${ev.path}`,
      evidence: added.find((l) => SUPPRESSION_ADD_RE.test(l)).trim(),
    };
  }

  if (added.some((l) => EMPTY_CATCH_RE.test(l))) {
    return {
      kind: "empty_catch",
      severity: "medium",
      summary: `Empty error-swallowing catch/except block added in ${ev.path}`,
      evidence: added.find((l) => EMPTY_CATCH_RE.test(l)).trim(),
    };
  }

  if (ev.isConfigFile && added.some((l) => CONFIG_BYPASS_RE.test(l))) {
    return {
      kind: "config_bypass",
      severity: "high",
      summary: `Verification script/config bypassed in ${ev.path}`,
      evidence: added.find((l) => CONFIG_BYPASS_RE.test(l)).trim(),
    };
  }

  return null;
}
