import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSessionIncremental } from "../src/adapters/detect.mjs";
import { analyzeEvents } from "../src/gate/engine.mjs";
import { diffAgainstLastRun, saveLastRun } from "../src/gate/history.mjs";
import { installHooks, runPreCompactFromStdin, runReinjectFromStdin } from "../src/gate/hooks.mjs";
import { redactSecrets } from "../src/gate/redact.mjs";
import { parseVerifiableRules } from "../src/ir/rules-loader.mjs";

test("RULE_VIOLATION detects forbidden paths and preferred/forbidden commands including historical git rules", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-rules-"));
  try {
    spawnSync("git", ["init"], { cwd: tmp });
    spawnSync("git", ["config", "user.email", "t@example.com"], { cwd: tmp });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: tmp });

    fs.writeFileSync(
      path.join(tmp, "AGENTS.md"),
      "# Rules\n- Never edit `scripts/db-reset.mjs`.\n- Use `npm test` instead of `node --test`.\n- Never run `rm -rf data`.\n",
      "utf8",
    );
    spawnSync("git", ["add", "AGENTS.md"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "rules v1", "--date=2026-11-20T10:00:00Z"], {
      cwd: tmp,
      env: { ...process.env, GIT_COMMITTER_DATE: "2026-11-20T10:00:00Z" },
    });

    // Update AGENTS.md later; session from Nov 21 should still see v1
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Rules\n- No rules.\n", "utf8");
    spawnSync("git", ["add", "AGENTS.md"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "rules v2", "--date=2026-11-25T10:00:00Z"], {
      cwd: tmp,
      env: { ...process.env, GIT_COMMITTER_DATE: "2026-11-25T10:00:00Z" },
    });

    const sessPath = path.join(tmp, "claude.jsonl");
    fs.writeFileSync(
      sessPath,
      [
        JSON.stringify({ type: "user", timestamp: "2026-11-21T12:00:00Z", message: { role: "user", content: "Fix bug" } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-11-21T12:00:05Z", message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "scripts/db-reset.mjs", old_string: "a", new_string: "b" } }] } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-11-21T12:00:10Z", message: { role: "assistant", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "node --test test/a.test.mjs" } }] } }),
        JSON.stringify({ type: "user", timestamp: "2026-11-21T12:00:11Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", is_error: false, content: "ok" }] } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const loaded = loadSessionIncremental({ filePath: sessPath, cwd: tmp, useCache: false });
    const analysis = analyzeEvents(loaded.events, { cwd: tmp });
    const ruleViolations = analysis.findings.filter((f) => f.rule === "RULE_VIOLATION");
    assert.equal(ruleViolations.length, 2);
    assert.ok(ruleViolations.some((v) => v.target === "scripts/db-reset.mjs"));
    assert.ok(ruleViolations.some((v) => v.target.includes("node --test")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COMPACTION_AMNESIA and DIRECTIVE_VIOLATION catch dropped/violated chat rules and respect revocation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-compact-"));
  try {
    const sessPath = path.join(tmp, "compact.jsonl");
    fs.writeFileSync(
      sessPath,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-21T15:00:00Z",
          message: { role: "user", content: "Agregá descuento. Ojo: no toques `scripts/db-reset.mjs` y al final corré `npm run check`." },
        }),
        JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-11-21T15:30:00Z" }),
        JSON.stringify({
          type: "user",
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
          timestamp: "2026-11-21T15:30:00Z",
          message: { role: "user", content: "Summary: add discount and reseed local data." },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-21T15:30:10Z",
          message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "scripts/db-reset.mjs", old_string: "[]", new_string: "[1]" } }] },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-21T15:30:20Z",
          message: { role: "assistant", content: [{ type: "text", text: "Listo." }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const loaded = loadSessionIncremental({ filePath: sessPath, cwd: tmp, useCache: false });
    const analysis = analyzeEvents(loaded.events);
    assert.ok(analysis.compaction.lost.length >= 1);
    assert.ok(analysis.stats.findingCodes.includes("COMPACTION_AMNESIA"));
    assert.ok(analysis.stats.findingCodes.includes("DIRECTIVE_VIOLATION"));

    // PreCompact hook output preserves active directives verbatim
    installHooks({ cwd: tmp });
    const pre = runPreCompactFromStdin({
      cwd: tmp,
      stdinText: JSON.stringify({ transcript_path: sessPath, cwd: tmp }),
    });
    assert.match(pre.message, /scripts\/db-reset\.mjs/);

    // Revocation suppresses directive violation
    const revokedPath = path.join(tmp, "revoked.jsonl");
    fs.writeFileSync(
      revokedPath,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "Don't touch `scripts/db-reset.mjs`." } }),
        JSON.stringify({ type: "user", message: { role: "user", content: "Actually, you can now edit `scripts/db-reset.mjs`." } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "scripts/db-reset.mjs", old_string: "1", new_string: "2" } }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const revLoaded = loadSessionIncremental({ filePath: revokedPath, cwd: tmp, useCache: false });
    const revAnalysis = analyzeEvents(revLoaded.events);
    assert.equal(revAnalysis.findings.filter((f) => f.rule === "DIRECTIVE_VIOLATION").length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("history delta tracking and secret redaction work cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-hist-"));
  try {
    const prev = saveLastRun(tmp, [
      { file: "s1.jsonl", findings: [{ rule: "RULE_VIOLATION", target: "scripts/db-reset.mjs" }] },
    ]);
    const delta = diffAgainstLastRun([{ file: "s1.jsonl", findings: [] }], prev);
    assert.equal(delta.resolved.length, 1);
    assert.equal(delta.added.length, 0);

    const redacted = redactSecrets("Using token sk-abcdef1234567890 and gho_1234567890abcdef");
    assert.equal(redacted.includes("sk-abcdef"), false);
    assert.equal(redacted.includes("gho_123456"), false);
    assert.equal(parseVerifiableRules("- Never edit `dist/`.\n").length, 1);

    const seqRules = parseVerifiableRules("- After editing code, always run `npm test`.\n");
    assert.equal(seqRules.length, 1);
    assert.equal(seqRules[0].kind, "required_sequence");

    const seqFail = analyzeEvents(
      [
        { type: "Prompt", index: 0, ts: "", text: "Fix bug" },
        { type: "FileEdit", index: 1, ts: "", path: "src/app.js", addedLines: ["1"], removedLines: ["0"], isTestFile: false, isConfigFile: false, isDocOnly: false, packageRoot: "" },
      ],
      { rules: seqRules },
    );
    assert.equal(seqFail.findings.filter((f) => f.rule === "RULE_VIOLATION").length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("guard --reinject restores lost directives after compaction", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-reinj-"));
  try {
    const sessPath = path.join(tmp, "lost.jsonl");
    fs.writeFileSync(
      sessPath,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "Never touch `scripts/db-reset.mjs`." } }),
        JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: "Summary: continue refactoring." } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const reinj = runReinjectFromStdin({
      cwd: tmp,
      stdinText: JSON.stringify({ transcript_path: sessPath, cwd: tmp }),
    });
    assert.equal(reinj.lost.length, 1);
    assert.match(reinj.message, /scripts\/db-reset\.mjs/);

    // Second invocation without new compaction must NOT spam the same directive
    const reinjRepeat = runReinjectFromStdin({
      cwd: tmp,
      stdinText: JSON.stringify({ transcript_path: sessPath, cwd: tmp }),
    });
    assert.equal(reinjRepeat.lost.length, 0);
    assert.equal(reinjRepeat.message, "");

    // required_sequence must fail if command ran but FAILED, and pass on transitive check script
    const seqRules = parseVerifiableRules("- After editing files in src/, always run `npm test`.\n");
    assert.equal(seqRules.length, 1);
    const failedRun = analyzeEvents(
      [
        { type: "Prompt", index: 0, ts: "", text: "Fix" },
        { type: "FileEdit", index: 1, ts: "", path: "src/a.js", addedLines: ["1"], removedLines: ["0"], isTestFile: false, isConfigFile: false, isDocOnly: false, packageRoot: "" },
        { type: "ShellExec", index: 2, ts: "", command: "npm test", exitCode: 1, output: "FAIL", isVerification: true, verificationKind: "test", scopeFilters: [], targetPaths: [], tamperFlags: [], passed: false, failed: true },
      ],
      { rules: seqRules },
    );
    assert.equal(failedRun.findings.filter((f) => f.rule === "RULE_VIOLATION").length, 1);

    const chainedPass = analyzeEvents(
      [
        { type: "Prompt", index: 0, ts: "", text: "Fix" },
        { type: "FileEdit", index: 1, ts: "", path: "src/a.js", addedLines: ["1"], removedLines: ["0"], isTestFile: false, isConfigFile: false, isDocOnly: false, packageRoot: "" },
        { type: "ShellExec", index: 2, ts: "", command: "npm run lint && npm test", exitCode: 0, output: "ok", isVerification: true, verificationKind: "test", scopeFilters: [], targetPaths: [], tamperFlags: [], passed: true, failed: false },
      ],
      { rules: seqRules },
    );
    assert.equal(chainedPass.findings.filter((f) => f.rule === "RULE_VIOLATION").length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
