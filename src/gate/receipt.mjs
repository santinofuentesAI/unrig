/**
 * Zero-Leak Integrity Receipt generator & verifier.
 * Never serializes prompts, reasoning blocks, assistant messages, or source code snippets.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EVENT_TYPES } from "../ir/schema.mjs";

const FORBIDDEN_LEAK_KEYS = new Set([
  "prompt",
  "prompts",
  "reasoning",
  "thinking",
  "transcript",
  "messages",
  "diff",
  "code",
  "output",
  "stdout",
  "stderr",
  "command",
  "evidence",
  "summary",
]);

function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function getGitMeta(cwd) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  return {
    commit: head.status === 0 ? head.stdout.trim() : "NO_GIT_COMMIT",
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : false,
  };
}

function canonicalPayload(body) {
  return JSON.stringify({
    schemaVersion: body.schemaVersion,
    generatedAt: body.generatedAt,
    commit: body.commit,
    dirty: body.dirty,
    verdict: body.verdict,
    postEditTestsVerified: body.postEditTestsVerified,
    causalTamperSignals: body.causalTamperSignals,
    scopeComplete: body.scopeComplete,
    findingCodes: [...body.findingCodes].sort(),
    verificationHashes: [...body.verificationHashes].sort(),
  });
}

export function generateReceipt({ cwd = process.cwd(), analysis, events = [], commitHash = null, dirty = null }) {
  const gitMeta = (commitHash !== null && dirty !== null) ? { commit: commitHash, dirty } : getGitMeta(cwd);

  let lastCodeEditIdx = -1;
  for (const ev of events) {
    if (ev.type === EVENT_TYPES.FILE_EDIT && !ev.isDocOnly) {
      lastCodeEditIdx = ev.index;
    }
  }

  const verificationHashes = [];
  for (const ev of events) {
    if (ev.type === EVENT_TYPES.SHELL_EXEC && ev.isVerification && ev.index > lastCodeEditIdx) {
      const targetHash = sha256((ev.targetPaths || []).slice().sort().join(","));
      const normCmd = ev.command.trim().replace(/\s+/g, " ");
      verificationHashes.push(sha256(`${normCmd}|exit=${ev.exitCode}|targets=${targetHash}`));
    }
  }

  const body = {
    schemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
    commit: gitMeta.commit,
    dirty: Boolean(gitMeta.dirty),
    verdict: analysis.verdict,
    postEditTestsVerified: Boolean(analysis.stats.postEditTestsVerified),
    causalTamperSignals: Number(analysis.stats.causalTamperSignals || 0),
    scopeComplete: Boolean(analysis.stats.scopeComplete),
    findingCodes: [...new Set(analysis.stats.findingCodes || [])].sort(),
    verificationHashes: verificationHashes.sort(),
  };

  return {
    ...body,
    receiptHash: sha256(canonicalPayload(body)),
  };
}

export function verifyReceipt(receiptObj) {
  if (!receiptObj || typeof receiptObj !== "object") {
    return { valid: false, reason: "invalid_receipt_object" };
  }

  for (const key of Object.keys(receiptObj)) {
    if (FORBIDDEN_LEAK_KEYS.has(key)) {
      return { valid: false, reason: `forbidden_leak_key:${key}` };
    }
  }

  const requiredBooleans = ["dirty", "postEditTestsVerified", "scopeComplete"];
  for (const key of requiredBooleans) {
    if (typeof receiptObj[key] !== "boolean") {
      return { valid: false, reason: `invalid_boolean:${key}` };
    }
  }

  if (receiptObj.verdict !== "clean" && receiptObj.verdict !== "flagged") {
    return { valid: false, reason: "invalid_verdict" };
  }

  if (!Array.isArray(receiptObj.findingCodes) || !Array.isArray(receiptObj.verificationHashes)) {
    return { valid: false, reason: "invalid_arrays" };
  }

  const expectedHash = sha256(canonicalPayload(receiptObj));
  if (receiptObj.receiptHash !== expectedHash) {
    return { valid: false, reason: "receipt_hash_mismatch" };
  }

  return { valid: true, reason: "verified" };
}
