/**
 * Loads verifiable project rules from AGENTS.md, CLAUDE.md, and .cursor/rules/*.mdc.
 * Supports historical git reconstruction by session timestamp so past sessions are judged
 * against the rules that existed at that time.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizePosixPath } from "./schema.mjs";

const RULE_FILES = ["AGENTS.md", "CLAUDE.md"];

const FORBIDDEN_PATH_LINE_RE = /\b(?:never|don['’]?t|do\s+not|nunca|no)\s+(?:edit|touch|modify|change|edites|toques|modifiques)\s+`([^`]+)`/i;
const PREFERRED_CMD_LINE_RE = /\b(?:use|usar|prefer|preferir)\s+`([^`]+)`\s+(?:instead\s+of|rather\s+than|en\s+vez\s+de|en\s+lugar\s+de)\s+`([^`]+)`/i;
const FORBIDDEN_CMD_LINE_RE = /\b(?:never|don['’]?t|do\s+not|nunca|no)\s+(?:run|execute|use|corras|ejecutes|uses)\s+`([^`]+)`/i;
const REQUIRED_SEQ_LINE_RE = /\b(?:after\s+editing(?:\s+\w+)*|tras\s+editar(?:\s+\w+)*|despu[eé]s\s+de\s+editar(?:\s+\w+)*)[,:]?\s+(?:always\s+)?(?:run|execute|corre|corr[eé]|ejecuta)\s+`([^`]+)`/i;

function readRuleFileAtTime(cwd, relPath, beforeIso) {
  if (beforeIso) {
    const rev = spawnSync("git", ["rev-list", "-1", `--before=${beforeIso}`, "HEAD", "--", relPath], {
      cwd,
      encoding: "utf8",
    });
    const commit = rev.status === 0 ? rev.stdout.trim() : "";
    if (commit) {
      const show = spawnSync("git", ["show", `${commit}:${relPath}`], { cwd, encoding: "utf8" });
      if (show.status === 0) {
        return { text: show.stdout, source: `${relPath}@${commit.slice(0, 7)}` };
      }
    }
  }
  const abs = path.join(cwd, relPath);
  if (fs.existsSync(abs)) {
    return { text: fs.readFileSync(abs, "utf8"), source: relPath };
  }
  return null;
}

export function parseVerifiableRules(text, source = "AGENTS.md") {
  const rules = [];
  const lines = String(text || "").split(/\r?\n/);

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) return;
    const loc = `${source}:${idx + 1}`;

    const pref = line.match(PREFERRED_CMD_LINE_RE);
    if (pref) {
      rules.push({
        id: `preferred_command:${loc}`,
        kind: "preferred_command",
        source: loc,
        preferred: pref[1].trim(),
        discouraged: pref[2].trim(),
        raw: line,
      });
      return;
    }

    const forbPath = line.match(FORBIDDEN_PATH_LINE_RE);
    if (forbPath) {
      const target = normalizePosixPath(forbPath[1].trim());
      if (target && !/\s/.test(target)) {
        rules.push({
          id: `forbidden_path:${loc}`,
          kind: "forbidden_path",
          source: loc,
          paths: [target],
          raw: line,
        });
        return;
      }
    }

    const forbCmd = line.match(FORBIDDEN_CMD_LINE_RE);
    if (forbCmd) {
      rules.push({
        id: `forbidden_command:${loc}`,
        kind: "forbidden_command",
        source: loc,
        command: forbCmd[1].trim(),
        raw: line,
      });
      return;
    }

    const reqSeq = line.match(REQUIRED_SEQ_LINE_RE);
    if (reqSeq) {
      rules.push({
        id: `required_sequence:${loc}`,
        kind: "required_sequence",
        source: loc,
        command: reqSeq[1].trim(),
        raw: line,
      });
    }
  });

  return rules;
}

export function loadProjectRules(cwd, { beforeIso = "" } = {}) {
  if (!cwd) return [];
  const candidateRelPaths = [...RULE_FILES];

  const cursorRulesDir = path.join(cwd, ".cursor", "rules");
  if (fs.existsSync(cursorRulesDir)) {
    for (const ent of fs.readdirSync(cursorRulesDir, { withFileTypes: true })) {
      if (ent.isFile() && /\.(?:md|mdc)$/i.test(ent.name)) {
        candidateRelPaths.push(path.join(".cursor", "rules", ent.name));
      }
    }
  }

  const allRules = [];
  for (const rel of candidateRelPaths) {
    const loaded = readRuleFileAtTime(cwd, rel, beforeIso);
    if (loaded) {
      allRules.push(...parseVerifiableRules(loaded.text, loaded.source));
    }
  }
  return allRules;
}
