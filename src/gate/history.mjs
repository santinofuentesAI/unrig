/**
 * Tracks last-run findings and compaction losses in `.unrig/last-run.json`
 * so `unrig audit` can measure before/after improvement.
 */

import fs from "node:fs";
import path from "node:path";

export function getLastRunPath(cwd) {
  return path.join(cwd, ".unrig", "last-run.json");
}

export function loadLastRun(cwd) {
  const p = getLastRunPath(cwd);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function buildFindingKeys(auditResults) {
  const keys = new Set();
  for (const r of auditResults) {
    for (const f of r.findings || []) {
      keys.add(`${path.basename(r.file)}|${f.rule}|${f.target}`);
    }
  }
  return [...keys].sort();
}

export function diffAgainstLastRun(auditResults, previous) {
  const currentKeys = new Set(buildFindingKeys(auditResults));
  const prevKeys = new Set(previous?.findingKeys || []);
  const added = [...currentKeys].filter((k) => !prevKeys.has(k));
  const resolved = [...prevKeys].filter((k) => !currentKeys.has(k));
  return {
    previousAt: previous?.generatedAt || null,
    previousCount: prevKeys.size,
    currentCount: currentKeys.size,
    added,
    resolved,
  };
}

export function saveLastRun(cwd, auditResults) {
  const p = getLastRunPath(cwd);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const findingKeys = buildFindingKeys(auditResults);
  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    sessionsAudited: auditResults.length,
    findingCount: findingKeys.length,
    findingKeys,
  };
  fs.writeFileSync(p, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return payload;
}
