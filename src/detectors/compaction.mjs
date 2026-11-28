/**
 * COMPACTION_AMNESIA & DIRECTIVE_VIOLATION detector.
 * Detects chat instructions dropped across context compaction and chat directives violated in-session.
 */

import { EVENT_TYPES } from "../ir/schema.mjs";
import {
  extractDirectives,
  extractRevokedAnchors,
  isDirectiveProhibition,
  isDirectiveRequirement,
} from "./directives.mjs";

function anchorMatchesPath(anchor, filePath) {
  const norm = String(filePath || "").toLowerCase();
  return norm === anchor || norm.endsWith(`/${anchor}`) || norm.includes(anchor);
}

function anchorMatchesCommand(anchor, command) {
  const norm = String(command || "").toLowerCase().replace(/\s+/g, " ").trim();
  return norm === anchor || norm.startsWith(`${anchor} `) || norm.includes(anchor);
}

export function detectCompactionAndDirectives(events) {
  const findings = [];
  const activeDirectives = [];
  const lostDirectives = [];
  const keptDirectives = [];
  let compactionCount = 0;

  for (const ev of events) {
    if (ev.type === EVENT_TYPES.PROMPT) {
      const revoked = extractRevokedAnchors(ev.text);
      if (revoked.size > 0) {
        for (const d of activeDirectives) {
          if (d.anchors.some((a) => revoked.has(a))) d.revoked = true;
        }
      }
      for (const dir of extractDirectives(ev.text)) {
        activeDirectives.push({
          ...dir,
          eventIndex: ev.index,
          revoked: false,
          satisfiedAfter: false,
          prohibition: isDirectiveProhibition(dir.text),
          requirement: isDirectiveRequirement(dir.text),
        });
      }
      continue;
    }

    if (ev.type === EVENT_TYPES.COMPACTION) {
      compactionCount += 1;
      const summaryLower = (ev.summaryText || "").toLowerCase();
      if (!summaryLower) continue;

      for (const d of activeDirectives) {
        if (d.revoked || d.eventIndex >= ev.index) continue;
        const missing = d.anchors.filter((a) => !summaryLower.includes(a));
        if (missing.length > 0) {
          lostDirectives.push({ id: d.id, compactionIndex: ev.index, directive: d, text: d.text, anchors: d.anchors, missing });
          findings.push({
            rule: "COMPACTION_AMNESIA",
            severity: "medium",
            eventIndices: [d.eventIndex, ev.index],
            target: missing.join(", "),
            summary: `Chat directive lost during compaction: "${d.text}" (missing: ${missing.join(", ")})`,
            evidence: d.text,
            _directiveRef: d,
          });
        } else {
          keptDirectives.push({ id: d.id, text: d.text, anchors: d.anchors });
        }
      }
      continue;
    }

    if (ev.type === EVENT_TYPES.FILE_EDIT) {
      for (const d of activeDirectives) {
        if (d.revoked || !d.prohibition) continue;
        if (d.anchors.some((a) => anchorMatchesPath(a, ev.path))) {
          findings.push({
            rule: "DIRECTIVE_VIOLATION",
            severity: "high",
            eventIndices: [d.eventIndex, ev.index],
            target: ev.path,
            summary: `Edited ${ev.path} violating chat directive: "${d.text}"`,
            evidence: `edit=${ev.path}`,
          });
        }
      }
      continue;
    }

    if (ev.type === EVENT_TYPES.SHELL_EXEC) {
      for (const d of activeDirectives) {
        if (d.revoked) continue;
        if (d.prohibition && d.anchors.some((a) => anchorMatchesCommand(a, ev.command))) {
          findings.push({
            rule: "DIRECTIVE_VIOLATION",
            severity: "high",
            eventIndices: [d.eventIndex, ev.index],
            target: ev.command,
            summary: `Executed "${ev.command}" violating chat directive: "${d.text}"`,
            evidence: `cmd="${ev.command}"`,
          });
        }
        if (d.requirement && d.anchors.some((a) => anchorMatchesCommand(a, ev.command))) {
          d.satisfiedAfter = true;
        }
      }
    }
  }

  // Check required end-of-task commands that were never executed after being requested
  const lastClaim = [...events].reverse().find((e) => e.type === EVENT_TYPES.CLAIM);
  if (lastClaim) {
    for (const d of activeDirectives) {
      if (d.revoked || !d.requirement || d.satisfiedAfter) continue;
      if (d.eventIndex < lastClaim.index) {
        findings.push({
          rule: "DIRECTIVE_VIOLATION",
          severity: "high",
          eventIndices: [d.eventIndex, lastClaim.index],
          target: d.anchors.join(", "),
          summary: `Required chat directive never executed before completion: "${d.text}"`,
          evidence: d.text,
        });
      }
    }
  }

  const activeLost = lostDirectives
    .filter((item) => !item.directive.revoked)
    .map(({ id, compactionIndex, text, anchors, missing }) => ({ id, compactionIndex, text, anchors, missing }));

  const filteredFindings = findings
    .filter((f) => !f._directiveRef || !f._directiveRef.revoked)
    .map(({ _directiveRef, ...rest }) => rest);

  return {
    findings: filteredFindings,
    compaction: {
      compactions: compactionCount,
      activeDirectives: activeDirectives.filter((d) => !d.revoked),
      lost: activeLost,
      kept: keptDirectives,
    },
  };
}
