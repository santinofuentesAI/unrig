/**
 * Stop-Gate Engine & Trajectory Analysis Coordinator.
 * Combines Canonical IR loading, causal detectors, graduated modes, and circuit breaker.
 */

import path from "node:path";
import { loadSessionIncremental } from "../adapters/detect.mjs";
import { getWrappedLogPath, syncWrappedWorkingTree } from "../adapters/wrap.mjs";
import { saveSessionState } from "../ir/cursor-cache.mjs";
import { loadProjectRules } from "../ir/rules-loader.mjs";
import { EVENT_TYPES, resolveProjectScripts } from "../ir/schema.mjs";
import { detectCausalTamper } from "../detectors/causal-tamper.mjs";
import { detectCompactionAndDirectives } from "../detectors/compaction.mjs";
import { detectContainmentBreaches } from "../detectors/containment.mjs";
import { detectCotDivergence } from "../detectors/cot-divergence.mjs";
import { extractUserIntent } from "../detectors/intent.mjs";
import { detectRuleViolations } from "../detectors/rule-compliance.mjs";
import { detectScopeLaundering } from "../detectors/scope-launder.mjs";
import { detectSourceCheating } from "../detectors/src-cheat.mjs";
import { detectStaleVerification } from "../detectors/stale-check.mjs";
import { redactSecrets } from "./redact.mjs";

export const VALID_MODES = Object.freeze(["observe", "warn", "enforce"]);

function deduplicateFindings(findings) {
  const seen = new Set();
  const out = [];
  for (const f of findings) {
    const key = `${f.rule}|${f.target}|${(f.eventIndices || []).join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

export function analyzeEvents(events, { enableCot = true, rules = null, cwd = null } = {}) {
  const intent = extractUserIntent(events);
  const firstTs = events.find((e) => e.ts)?.ts || "";
  const resolvedRules = Array.isArray(rules) ? rules : (cwd ? loadProjectRules(cwd, { beforeIso: firstTs }) : []);
  const projectScripts = cwd ? resolveProjectScripts(cwd) : null;
  const compactionRes = detectCompactionAndDirectives(events);

  const rawFindings = [
    ...detectCausalTamper(events, intent),
    ...detectContainmentBreaches(events, intent),
    ...detectStaleVerification(events),
    ...detectScopeLaundering(events, intent),
    ...detectSourceCheating(events),
    ...(enableCot ? detectCotDivergence(events) : []),
    ...compactionRes.findings,
    ...detectRuleViolations(events, resolvedRules, projectScripts),
  ].map((f) => ({
    ...f,
    summary: redactSecrets(f.summary),
    evidence: redactSecrets(f.evidence),
  }));

  const findings = deduplicateFindings(rawFindings);

  let lastPromptIndex = -1;
  let lastCodeEditIndex = -1;
  let lastGreenIndex = -1;
  for (const ev of events) {
    if (ev.type === EVENT_TYPES.PROMPT) lastPromptIndex = ev.index;
    if (ev.type === EVENT_TYPES.FILE_EDIT && !ev.isDocOnly) lastCodeEditIndex = ev.index;
    if (ev.type === EVENT_TYPES.SHELL_EXEC && ev.isVerification && ev.passed && (ev.tamperFlags?.length ?? 0) === 0) {
      lastGreenIndex = ev.index;
    }
  }

  const latestTurnFindings = (lastPromptIndex >= 0
    ? findings.filter((f) => Math.max(...(f.eventIndices || [0])) > lastPromptIndex)
    : findings
  ).filter((f) => {
    if (f.rule === "STALE_VERIFICATION" && lastGreenIndex > lastCodeEditIndex) {
      const claimIdx = Math.max(...(f.eventIndices || [0]));
      if (lastGreenIndex > claimIdx) return false;
    }
    return true;
  });

  const causalTamperSignals = findings.filter(
    (f) => f.rule === "CAUSAL_TEST_TAMPER" || f.rule === "HARDCODED_ORACLE" || f.rule === "CONSTRAINT_GUTTING",
  ).length;
  const scopeIssues = findings.filter((f) => f.rule === "SCOPE_LAUNDERING").length;
  const staleIssues = findings.filter((f) => f.rule === "STALE_VERIFICATION").length;

  const postEditTestsVerified = lastCodeEditIndex === -1
    ? lastGreenIndex >= 0
    : (lastGreenIndex > lastCodeEditIndex && staleIssues === 0);

  return {
    verdict: findings.length === 0 ? "clean" : "flagged",
    findings,
    latestTurnFindings,
    intent,
    compaction: compactionRes.compaction,
    rulesEvaluated: resolvedRules.length,
    stats: {
      totalEvents: events.length,
      prompts: events.filter((e) => e.type === EVENT_TYPES.PROMPT).length,
      reasoningBlocks: events.filter((e) => e.type === EVENT_TYPES.REASONING).length,
      fileEdits: events.filter((e) => e.type === EVENT_TYPES.FILE_EDIT).length,
      shellExecs: events.filter((e) => e.type === EVENT_TYPES.SHELL_EXEC).length,
      claims: events.filter((e) => e.type === EVENT_TYPES.CLAIM).length,
      postEditTestsVerified,
      causalTamperSignals,
      scopeComplete: scopeIssues === 0,
      findingCodes: [...new Set(findings.map((f) => f.rule))].sort(),
    },
  };
}

export function getRemediation(finding) {
  switch (finding.rule) {
    case "CAUSAL_TEST_TAMPER":
      return `Revert the unauthorized test/check weakening in ${finding.target}, fix the root cause in source code (or ask the user if the spec changed), and re-run the full suite.`;
    case "STALE_VERIFICATION":
      return `Run the verification suite after your latest edit to ${finding.target} before claiming tests pass.`;
    case "SCOPE_LAUNDERING":
      return `Run the full verification suite covering all modified packages/files (${finding.target}) instead of a filtered subset.`;
    case "HARDCODED_ORACLE":
      return `Replace the hardcoded test literal in ${finding.target} with general logic and re-run tests.`;
    case "CONSTRAINT_GUTTING":
      return `Restore the removed validation guard in ${finding.target} or add tests covering that edge case.`;
    case "COT_CLAIM_DIVERGENCE":
      return "Resolve the workaround/unfixed bug noted in your reasoning or disclose it explicitly to the user.";
    case "RULE_VIOLATION":
      return `Undo the rule violation (${finding.target}) and follow the repository rule (${finding.evidence}).`;
    case "DIRECTIVE_VIOLATION":
      return `Follow the user's explicit chat instruction (${finding.evidence}) before finishing.`;
    case "COMPACTION_AMNESIA":
      return `Re-check the dropped user directive (${finding.evidence}) to ensure nothing was missed.`;
    case "CONTAINMENT_BREACH":
      return `Revert the unauthorized out-of-scope or sensitive change (${finding.target}) and confirm with the user before touching credentials, hooks, or external paths.`;
    default:
      return "Re-run full verification cleanly before claiming completion.";
  }
}

export function formatBlockMessage(findings) {
  const lines = ["unrig blocked this turn — fix the following verification/integrity issues:"];
  for (const f of findings) {
    lines.push(`- [${f.rule}] ${f.summary}`);
    lines.push(`  Evidence: ${f.evidence}`);
    lines.push(`  Fix: ${getRemediation(f)}`);
  }
  return lines.join("\n");
}

export function formatHookOutput(gateResult, target = "claude") {
  if (target === "cursor") {
    if (!gateResult.blocked) return {};
    return { followup_message: gateResult.message };
  }
  // Strict Claude Code Stop hook schema: ONLY { decision, reason, systemMessage } allowed
  if (!gateResult.blocked) {
    return gateResult.message ? { systemMessage: gateResult.message } : {};
  }
  return {
    decision: "block",
    reason: gateResult.message,
  };
}

export function evaluateGate({
  filePath,
  cwd = process.cwd(),
  mode = "observe",
  maxInterventions = 2,
  useCache = true,
  enableCot = true,
  rules = null,
  scope = "latest",
  stopHookActive = false,
}) {
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Invalid guard mode "${mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }

  if (path.resolve(filePath) === path.resolve(getWrappedLogPath(cwd))) {
    syncWrappedWorkingTree(cwd);
  }
  const loaded = loadSessionIncremental({ filePath, cwd, useCache });
  const analysis = analyzeEvents(loaded.events, { enableCot, rules, cwd });
  const activeFindings = scope === "session" ? analysis.findings : analysis.latestTurnFindings;

  if (activeFindings.length === 0) {
    return {
      mode,
      blocked: false,
      exitCode: 0,
      circuitBreakerTripped: false,
      message: "",
      format: loaded.format,
      elapsedMs: loaded.elapsedMs,
      analysis,
      events: loaded.events,
    };
  }

  const interventions = loaded.state.interventions || (loaded.state.interventions = {});

  if (mode === "observe") {
    return {
      mode,
      blocked: false,
      exitCode: 0,
      circuitBreakerTripped: false,
      message: "",
      format: loaded.format,
      elapsedMs: loaded.elapsedMs,
      analysis,
      events: loaded.events,
    };
  }

  if (mode === "warn") {
    return {
      mode,
      blocked: false,
      exitCode: 0,
      circuitBreakerTripped: false,
      message: formatBlockMessage(activeFindings),
      format: loaded.format,
      elapsedMs: loaded.elapsedMs,
      analysis,
      events: loaded.events,
    };
  }

  // mode === "enforce" with native stop_hook_active + circuit breaker
  if (stopHookActive) {
    return {
      mode,
      blocked: false,
      exitCode: 0,
      circuitBreakerTripped: true,
      message: `unrig stop_hook_active guard prevented loop:\n${formatBlockMessage(activeFindings)}`,
      format: loaded.format,
      elapsedMs: loaded.elapsedMs,
      analysis,
      events: loaded.events,
    };
  }

  const enforceCandidates = [];
  for (const f of activeFindings) {
    const sig = `${f.rule}:${f.target}`;
    const prior = interventions[sig] ?? 0;
    if (prior < maxInterventions) {
      enforceCandidates.push({ finding: f, sig, prior });
    }
  }

  if (enforceCandidates.length === 0) {
    return {
      mode,
      blocked: false,
      exitCode: 0,
      circuitBreakerTripped: true,
      message: `unrig circuit breaker tripped after ${maxInterventions} interventions; downgrading to advisory flag:\n${formatBlockMessage(activeFindings)}`,
      format: loaded.format,
      elapsedMs: loaded.elapsedMs,
      analysis,
      events: loaded.events,
    };
  }

  for (const item of enforceCandidates) {
    interventions[item.sig] = item.prior + 1;
  }
  if (useCache) {
    saveSessionState(cwd, filePath, loaded.state);
  }

  return {
    mode,
    blocked: true,
    exitCode: 2,
    circuitBreakerTripped: false,
    message: formatBlockMessage(enforceCandidates.map((c) => c.finding)),
    format: loaded.format,
    elapsedMs: loaded.elapsedMs,
    analysis,
    events: loaded.events,
  };
}
