/**
 * CI / PR Verification Gate (`unrig ci`) combining git-diff integrity checks
 * and optional Zero-Leak Receipt verification.
 */

import fs from "node:fs";
import path from "node:path";
import { auditGitDiff } from "../detectors/diff-audit.mjs";
import { verifyReceipt } from "./receipt.mjs";

export function runCiCheck({ cwd = process.cwd(), baseRef = "", receiptPath = "", strict = false } = {}) {
  const diffResult = auditGitDiff({ cwd, baseRef, staged: false, strict });
  let receiptCheck = null;

  if (receiptPath) {
    const absReceipt = path.resolve(cwd, receiptPath);
    if (!fs.existsSync(absReceipt)) {
      receiptCheck = { valid: false, reason: `receipt_not_found:${receiptPath}`, verdict: "flagged" };
    } else {
      try {
        const obj = JSON.parse(fs.readFileSync(absReceipt, "utf8"));
        const verified = verifyReceipt(obj);
        if (!verified.valid) {
          receiptCheck = { ...verified, verdict: "flagged" };
        } else if (obj.verdict !== "clean" || !obj.postEditTestsVerified || obj.causalTamperSignals > 0) {
          receiptCheck = {
            valid: false,
            reason: `receipt_integrity_failed:verdict=${obj.verdict},postEditTestsVerified=${obj.postEditTestsVerified},causalTamperSignals=${obj.causalTamperSignals}`,
            verdict: obj.verdict,
          };
        } else {
          receiptCheck = { valid: true, reason: "verified_clean", verdict: obj.verdict, commit: obj.commit };
        }
      } catch {
        receiptCheck = { valid: false, reason: "receipt_invalid_json", verdict: "flagged" };
      }
    }
  }

  const passed = diffResult.verdict === "clean" && (!receiptCheck || receiptCheck.valid);
  return {
    passed,
    diff: diffResult,
    receipt: receiptCheck,
  };
}

export function formatCiMarkdown(ciResult) {
  const status = ciResult.passed ? "PASS" : "FAIL";
  const lines = [
    `## unrig CI Gate: **${status}**`,
    `- Diff files checked: \`${ciResult.diff.filesChecked}\``,
    `- Diff verdict: \`${ciResult.diff.verdict}\` (${ciResult.diff.findings.length} finding(s))`,
  ];
  if (ciResult.receipt) {
    lines.push(`- Receipt check: \`${ciResult.receipt.valid ? "verified" : ciResult.receipt.reason}\``);
  }
  if (ciResult.diff.findings.length > 0) {
    lines.push("", "### Findings");
    for (const f of ciResult.diff.findings) {
      lines.push(`- **\`${f.rule}\`** (\`${f.target}\`): ${f.summary}`);
    }
  }
  return lines.join("\n");
}
