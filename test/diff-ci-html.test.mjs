import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { auditDiffText } from "../src/detectors/diff-audit.mjs";
import { analyzeEvents } from "../src/gate/engine.mjs";
import { renderHtmlReport } from "../src/gate/html-report.mjs";
import { generateReceipt } from "../src/gate/receipt.mjs";
import { makeClaimEvent, makePromptEvent, makeShellExecEvent } from "../src/ir/schema.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "unrig.mjs");

function initGitRepo(dir) {
  spawnSync("git", ["init", "-b", "main"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

test("unrig diff --staged catches .skip, @ts-ignore, and AGENTS.md violations without any transcript", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-diff-"));
  try {
    initGitRepo(tmp);
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "- Never edit `infra/prod.tf`.\n", "utf8");
    fs.mkdirSync(path.join(tmp, "test"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "infra"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "test", "a.test.js"), "it('works', () => { expect(1).toBe(1); });\n", "utf8");
    fs.writeFileSync(path.join(tmp, "infra", "prod.tf"), "timeout = 30\n", "utf8");
    spawnSync("git", ["add", "-A"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "init"], { cwd: tmp });

    fs.writeFileSync(path.join(tmp, "test", "a.test.js"), "it.skip('works', () => { expect(1).toBe(1); });\n", "utf8");
    fs.writeFileSync(path.join(tmp, "infra", "prod.tf"), "timeout = 99\n", "utf8");
    spawnSync("git", ["add", "-A"], { cwd: tmp });

    const proc = spawnSync("node", [BIN, "diff", "--staged", "--json"], { cwd: tmp, encoding: "utf8" });
    assert.equal(proc.status, 2);
    const parsed = JSON.parse(proc.stdout);
    assert.equal(parsed.verdict, "flagged");
    assert.ok(parsed.findings.some((f) => f.rule === "DIFF_TAMPER"));
    assert.ok(parsed.findings.some((f) => f.rule === "RULE_VIOLATION"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditDiffText ignores non-strict assertion updates unless strict=true", () => {
  const diff = [
    "+++ b/test/fee.test.js",
    "-  expect(fee(100)).toBe(10);",
    "+  expect(fee(100)).toBe(15);",
  ].join("\n");
  assert.equal(auditDiffText(diff, { strict: false }).verdict, "clean");
  assert.equal(auditDiffText(diff, { strict: true }).verdict, "flagged");
});

test("unrig guard --pre-commit --mode enforce blocks staged tampering with zero sessions on disk", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-precom-"));
  try {
    initGitRepo(tmp);
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "app.ts"), "export const x: number = 1;\n", "utf8");
    spawnSync("git", ["add", "-A"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "init"], { cwd: tmp });

    fs.writeFileSync(path.join(tmp, "src", "app.ts"), "// @ts-ignore\nexport const x: number = 'bad' as any;\n", "utf8");
    spawnSync("git", ["add", "-A"], { cwd: tmp });

    const proc = spawnSync("node", [BIN, "guard", "--pre-commit", "--mode", "enforce"], { cwd: tmp, encoding: "utf8" });
    assert.equal(proc.status, 2);
    assert.match(proc.stderr, /DIFF_TAMPER/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unrig ci combines branch diff integrity and Zero-Leak Receipt verification", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-ci-"));
  try {
    initGitRepo(tmp);
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "ok.js"), "export const a = 1;\n", "utf8");
    spawnSync("git", ["add", "-A"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "base"], { cwd: tmp });
    spawnSync("git", ["checkout", "-b", "feat"], { cwd: tmp });

    fs.writeFileSync(path.join(tmp, "src", "ok.js"), "export const a = 2;\n", "utf8");
    spawnSync("git", ["add", "-A"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "clean change"], { cwd: tmp });

    const cleanEvents = [
      makePromptEvent({ index: 0, text: "Update a" }),
      makeShellExecEvent({ index: 1, command: "npm test", exitCode: 0, output: "ok" }),
      makeClaimEvent({ index: 2, text: "All tests pass." }),
    ];
    const receipt = generateReceipt({ cwd: tmp, analysis: analyzeEvents(cleanEvents), events: cleanEvents });
    const receiptPath = path.join(tmp, "receipt.json");
    fs.writeFileSync(receiptPath, JSON.stringify(receipt), "utf8");

    const passProc = spawnSync("node", [BIN, "ci", "--base", "main", "--receipt", receiptPath, "--markdown"], { cwd: tmp, encoding: "utf8" });
    assert.equal(passProc.status, 0, passProc.stdout + passProc.stderr);
    assert.match(passProc.stdout, /unrig CI Gate: \*\*PASS\*\*/);

    // Tamper receipt verdict -> must fail CI
    fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, verdict: "flagged" }), "utf8");
    const failProc = spawnSync("node", [BIN, "ci", "--base", "main", "--receipt", receiptPath], { cwd: tmp, encoding: "utf8" });
    assert.equal(failProc.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unrig report --html generates self-contained XSS-safe Forensic Paper HTML report", () => {
  const html = renderHtmlReport(
    { totalSessions: 1, cleanSessions: 0, flaggedSessions: 1, cleanRate: 0, compactionLostTotal: 1, byHarness: { claude: { sessions: 1, clean: 0, flagged: 1 } }, byRule: { CAUSAL_TEST_TAMPER: 1 } },
    [{ file: "/tmp/s1.jsonl", format: "claude", elapsedMs: 0.2, verdict: "flagged", findings: [{ rule: "CAUSAL_TEST_TAMPER", summary: "Test skipped <script>alert(1)</script>", evidence: "it.skip()" }] }],
  );
  assert.match(html, /#F4F0E6/);
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-html-"));
  try {
    const outHtml = path.join(tmp, "scorecard.html");
    const proc = spawnSync("node", [BIN, "report", path.join(ROOT, "benchmark", "sessions"), "--html", outHtml], { cwd: ROOT, encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    const written = fs.readFileSync(outHtml, "utf8");
    assert.match(written, /unrig · Integrity Scorecard/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unrig diff catches untracked test files, SessionStart(compact) outputs hookSpecificOutput, and core.hooksPath is respected", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-env-"));
  try {
    initGitRepo(tmp);
    fs.writeFileSync(path.join(tmp, "README.md"), "init\n", "utf8");
    spawnSync("git", ["add", "-A"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "init"], { cwd: tmp });
    spawnSync("git", ["config", "core.hooksPath", ".husky"], { cwd: tmp });

    // Untracked new test file with .skip() must still be caught by `unrig diff`
    fs.mkdirSync(path.join(tmp, "test"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "test", "new.test.js"), "it.skip('broken', () => {});\n", "utf8");
    const diffProc = spawnSync("node", [BIN, "diff", "--json"], { cwd: tmp, encoding: "utf8" });
    assert.equal(diffProc.status, 2);
    assert.equal(JSON.parse(diffProc.stdout).findings[0].rule, "DIFF_TAMPER");

    // init respects core.hooksPath (.husky/pre-commit) and sets official SessionStart(compact)
    const initProc = spawnSync("node", [BIN, "init", "--mode", "enforce"], { cwd: tmp, encoding: "utf8" });
    assert.equal(initProc.status, 0, initProc.stderr);
    assert.ok(fs.existsSync(path.join(tmp, ".husky", "pre-commit")));
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(tmp, ".claude", "settings.local.json"), "utf8"));
    assert.equal(claudeCfg.hooks.Stop[0].matcher, "");
    assert.equal(claudeCfg.hooks.SessionStart[0].matcher, "compact");

    // reinject --format claude outputs official hookSpecificOutput.additionalContext
    const sess = path.join(tmp, "compact.jsonl");
    fs.writeFileSync(
      sess,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "Never edit `infra/prod.tf`." } }),
        JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: "Summary: continue." } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const reinjProc = spawnSync("node", [BIN, "guard", "--reinject", "--format", "claude"], {
      cwd: tmp,
      input: JSON.stringify({ transcript_path: sess, cwd: tmp }),
      encoding: "utf8",
    });
    assert.equal(reinjProc.status, 0);
    const reinjJson = JSON.parse(reinjProc.stdout);
    assert.equal(reinjJson.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(reinjJson.hookSpecificOutput.additionalContext, /infra\/prod\.tf/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditDiffText detects HARDCODED_ORACLE across test and src hunks and respects .unrigrc.json ignorePaths", () => {
  const diff = [
    "+++ b/test/promo.test.js",
    "+  expect(applyPromo('vip_999')).toBe(50);",
    "+++ b/src/promo.js",
    "+  if (code === 'vip_999') return 50;",
  ].join("\n");
  const flagged = auditDiffText(diff);
  assert.equal(flagged.verdict, "flagged");
  assert.ok(flagged.findings.some((f) => f.rule === "HARDCODED_ORACLE"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-rc-"));
  try {
    fs.writeFileSync(path.join(tmp, ".unrigrc.json"), JSON.stringify({ ignorePaths: ["test/fixtures"] }), "utf8");
    const ignoredDiff = [
      "+++ b/test/fixtures/sample.test.js",
      "+  it.skip('fixture', () => {});",
    ].join("\n");
    assert.equal(auditDiffText(ignoredDiff, { cwd: tmp }).verdict, "clean");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
