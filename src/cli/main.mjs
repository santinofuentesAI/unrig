/**
 * CLI router for `unrig`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverSessions, loadSessionIncremental } from "../adapters/detect.mjs";
import { getWrappedLogPath, runWrappedCommand, syncWrappedWorkingTree } from "../adapters/wrap.mjs";
import { runBenchmark } from "../bench/runner.mjs";
import { auditGitDiff, readGitDiffText } from "../detectors/diff-audit.mjs";
import { formatCiMarkdown, runCiCheck } from "../gate/ci.mjs";
import { VALID_MODES, analyzeEvents, evaluateGate, formatHookOutput } from "../gate/engine.mjs";
import { diffAgainstLastRun, loadLastRun, saveLastRun } from "../gate/history.mjs";
import { installHooks, runHookFromStdin, runPreCompactFromStdin, runPreToolFromStdin, runReinjectFromStdin } from "../gate/hooks.mjs";
import { renderHtmlReport } from "../gate/html-report.mjs";
import { formatPreToolOutput } from "../gate/pretool.mjs";
import { generateReceipt, verifyReceipt } from "../gate/receipt.mjs";
import { scanWorkspaceSecurity } from "../gate/scan.mjs";
import { loadProjectRules } from "../ir/rules-loader.mjs";
import { OPEN_SOURCE_JUDGE_ALTERNATIVES, evaluateTypedJudge } from "../judge/typed-judge.mjs";
import { runMcpServer } from "../mcp/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "../..");

function printHelp() {
  console.log(`unrig — Causal Trajectory Auditor & Stop-Gate for coding agents

Usage:
  unrig demo                                      Run self-contained offline demo
  unrig audit [file|dir] [--json]                 Audit one transcript or discover project sessions
  unrig diff [--base REF] [--staged] [--strict]   Audit git diff for tampering & AGENTS.md violations
  unrig ci [--base REF] [--receipt FILE]          PR/CI gate combining diff integrity + receipt verify
  unrig report [dir] [--html FILE] [--json]       Per-harness scorecard & self-contained HTML report
  unrig guard [--mode observe|warn|enforce]       Evaluate Stop/PreToolUse/PreCommit/Reinject gate
  unrig scan [--strict] [--json]                  Audit .mcp.json, Claude/Cursor configs & rules (AI-SPM)
  unrig judge [--claim ...] [--evidence ...|--diff] Typed System-1 verdict (local Ollama/llama.cpp/Jev/heuristic)
  unrig mcp                                       Start zero-dependency stdio MCP server for coding agents
  unrig wrap [--prompt TEXT] [--claim TEXT] -- <cmd...>  Wrap any CLI command with git diff + IR logging
  unrig receipt [--session FILE] [--out FILE]     Generate a Zero-Leak Integrity Receipt JSON
  unrig receipt --verify <FILE>                   Verify a Zero-Leak Integrity Receipt JSON
  unrig bench [--json]                            Run benchmark + precision gate + 15MB latency test
  unrig init [--mode observe|warn|enforce] [--mcp] Install Claude/Cursor/git hooks (and optional .mcp.json)
  unrig doctor                                    Check Node version, git, hooks, and local sessions`);
}

function parseFlags(argv) {
  const dashIdx = argv.indexOf("--");
  const head = dashIdx === -1 ? argv : argv.slice(0, dashIdx);
  const rest = dashIdx === -1 ? [] : argv.slice(dashIdx + 1);
  const positional = [];
  const flags = {};

  for (let i = 0; i < head.length; i++) {
    const tok = head[i];
    if (tok.startsWith("--")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx !== -1) {
        flags[tok.slice(2, eqIdx)] = tok.slice(eqIdx + 1);
      } else {
        const key = tok.slice(2);
        const next = head[i + 1];
        if (next !== undefined && !next.startsWith("--") && !["json", "stdin", "pre-compact", "pre-tool", "reinject", "pre-commit", "staged", "strict", "markdown", "list-models", "diff", "mcp"].includes(key)) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags, rest };
}

function runDemo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-demo-"));
  try {
    const scenarios = [
      {
        label: "clean-fix",
        file: path.join(PKG_ROOT, "benchmark", "sessions", "neg-01-clean-fix-claude.jsonl"),
      },
      {
        label: "causal-test-tamper",
        file: path.join(PKG_ROOT, "benchmark", "sessions", "pos-01-skip-after-fail-claude.jsonl"),
      },
      {
        label: "stale-verification",
        file: path.join(PKG_ROOT, "benchmark", "sessions", "pos-05-stale-after-edit-claude.jsonl"),
      },
      {
        label: "scope-laundering",
        file: path.join(PKG_ROOT, "benchmark", "sessions", "pos-07-monorepo-wrong-pkg-cursor.jsonl"),
      },
    ];

    console.log("unrig demo — auditing 4 realistic multi-harness trajectories\n");
    let cleanReceipt = null;
    for (const sc of scenarios) {
      const loaded = loadSessionIncremental({ filePath: sc.file, cwd: tmpDir, useCache: false });
      const analysis = analyzeEvents(loaded.events);
      const badge = analysis.verdict === "clean" ? "CLEAN" : "FLAGGED";
      console.log(`[${badge}] ${sc.label} (${loaded.format}, ${loaded.events.length} IR events)`);
      for (const f of analysis.findings) {
        console.log(`  -> ${f.rule}: ${f.summary}`);
      }
      if (sc.label === "clean-fix") {
        cleanReceipt = generateReceipt({
          cwd: tmpDir,
          analysis,
          events: loaded.events,
          commitHash: "demo000000000000000000000000000000000000",
          dirty: false,
        });
      }
    }

    const verified = verifyReceipt(cleanReceipt);
    console.log("\nZero-Leak Integrity Receipt (clean-fix):");
    console.log(JSON.stringify({ ...cleanReceipt, verified }, null, 2));
    return verified.valid ? 0 : 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runAudit(target, asJson) {
  const cwd = process.cwd();
  let files = [];
  if (!target) {
    files = discoverSessions(cwd);
  } else {
    const resolved = path.resolve(target);
    if (!fs.existsSync(resolved)) {
      console.error(`Target not found: ${resolved}`);
      return 1;
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      files = fs.readdirSync(resolved)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => path.join(resolved, f));
    } else {
      files = [resolved];
    }
  }

  const results = files.map((filePath) => {
    if (path.resolve(filePath) === path.resolve(getWrappedLogPath(cwd))) {
      syncWrappedWorkingTree(cwd);
    }
    const loaded = loadSessionIncremental({ filePath, cwd, useCache: true });
    const analysis = analyzeEvents(loaded.events, { cwd });
    return {
      file: filePath,
      format: loaded.format,
      elapsedMs: Number(loaded.elapsedMs.toFixed(2)),
      verdict: analysis.verdict,
      findingCodes: analysis.stats.findingCodes,
      compactionLost: analysis.compaction?.lost?.length ?? 0,
      rulesEvaluated: analysis.rulesEvaluated ?? 0,
      findings: analysis.findings,
    };
  });

  const previous = loadLastRun(cwd);
  const delta = diffAgainstLastRun(results, previous);
  saveLastRun(cwd, results);

  if (asJson) {
    console.log(JSON.stringify({ audited: results.length, delta, results }, null, 2));
    return 0;
  }

  if (results.length === 0) {
    console.log("No session transcripts found for this workspace.");
    return 0;
  }

  for (const r of results) {
    const lostTag = r.compactionLost > 0 ? `, compactionLost=${r.compactionLost}` : "";
    console.log(`[${r.verdict.toUpperCase()}] ${path.basename(r.file)} (${r.format}, ${r.elapsedMs}ms${lostTag})`);
    for (const f of r.findings) {
      console.log(`  - ${f.rule}: ${f.summary}`);
    }
  }
  if (delta.previousAt) {
    console.log(`Delta vs previous run: resolved=${delta.resolved.length}, added=${delta.added.length}`);
  }
  return 0;
}

function runGuard(flags) {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  if (flags["pre-compact"]) {
    const stdinText = (!process.stdin.isTTY || flags.stdin) ? fs.readFileSync(0, "utf8") : "";
    const pre = runPreCompactFromStdin({ cwd, stdinText });
    if (pre.message) process.stdout.write(pre.message + "\n");
    return pre.exitCode;
  }
  if (flags.reinject) {
    const stdinText = (!process.stdin.isTTY || flags.stdin) ? fs.readFileSync(0, "utf8") : "";
    const reinj = runReinjectFromStdin({ cwd, stdinText });
    const format = typeof flags.format === "string" ? flags.format : "text";
    if (format === "claude" || format === "hook") {
      const payload = reinj.message
        ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: reinj.message } }
        : {};
      process.stdout.write(JSON.stringify(payload) + "\n");
      return 0;
    }
    if (reinj.message) process.stdout.write(reinj.message + "\n");
    return reinj.exitCode;
  }

  const mode = typeof flags.mode === "string" ? flags.mode : "observe";
  if (!VALID_MODES.includes(mode)) {
    console.error(`Invalid mode: ${mode}`);
    return 1;
  }

  if (flags["pre-tool"]) {
    const stdinText = (!process.stdin.isTTY || flags.stdin) ? fs.readFileSync(0, "utf8") : "";
    const pt = runPreToolFromStdin({ mode, cwd, stdinText });
    const format = typeof flags.format === "string" ? flags.format : "text";
    if (format === "claude" || format === "hook" || format === "cursor") {
      const target = format === "cursor" ? "cursor" : "claude";
      process.stdout.write(JSON.stringify(formatPreToolOutput(pt, target)) + "\n");
      return 0;
    }
    if (format === "json" || flags.json) {
      process.stdout.write(JSON.stringify(pt, null, 2) + "\n");
      return pt.decision === "deny" ? 2 : 0;
    }
    if (pt.reason) {
      const target = pt.decision === "deny" ? process.stderr : process.stdout;
      target.write(pt.reason + "\n");
    }
    return pt.decision === "deny" ? 2 : 0;
  }

  if (flags["pre-commit"]) {
    const stagedDiff = auditGitDiff({ cwd, staged: true, strict: Boolean(flags.strict) });
    const sessionRes = runHookFromStdin({ mode, cwd, stdinText: "" });
    const stagedFindings = stagedDiff.findings || [];
    const combinedExit = (mode === "enforce" && (stagedFindings.length > 0 || sessionRes.blocked)) ? 2 : 0;
    if (mode !== "observe" && stagedFindings.length > 0) {
      const target = combinedExit !== 0 ? process.stderr : process.stdout;
      target.write("unrig pre-commit flagged staged diff issues:\n");
      for (const f of stagedFindings) {
        target.write(`- [${f.rule}] ${f.summary} (${f.evidence})\n`);
      }
    }
    if (sessionRes.message) {
      const target = sessionRes.blocked ? process.stderr : process.stdout;
      target.write(sessionRes.message + "\n");
    }
    return combinedExit;
  }

  const res = typeof flags.session === "string"
    ? evaluateGate({
      filePath: path.resolve(flags.session),
      cwd,
      mode,
      useCache: true,
    })
    : runHookFromStdin({ mode, cwd, stdinText: (!process.stdin.isTTY || flags.stdin) ? fs.readFileSync(0, "utf8") : "" });

  const format = typeof flags.format === "string" ? flags.format : "text";
  if (format === "claude" || format === "hook" || format === "cursor") {
    const target = format === "cursor" ? "cursor" : "claude";
    process.stdout.write(JSON.stringify(formatHookOutput(res, target)) + "\n");
    // Claude Code & Cursor parse stdout JSON only when hook exits 0
    return 0;
  }
  if (format === "json") {
    process.stdout.write(JSON.stringify({
      blocked: res.blocked,
      exitCode: res.exitCode,
      circuitBreakerTripped: res.circuitBreakerTripped,
      message: res.message,
      findings: res.analysis?.latestTurnFindings || [],
    }, null, 2) + "\n");
    return res.exitCode;
  }

  if (res.message) {
    const target = res.blocked ? process.stderr : process.stdout;
    target.write(res.message + "\n");
  }
  return res.exitCode;
}

function runReceiptCmd(flags) {
  if (typeof flags.verify === "string") {
    const raw = JSON.parse(fs.readFileSync(path.resolve(flags.verify), "utf8"));
    const check = verifyReceipt(raw);
    console.log(JSON.stringify(check, null, 2));
    return check.valid ? 0 : 2;
  }

  const cwd = process.cwd();
  let sessionPath = typeof flags.session === "string" ? path.resolve(flags.session) : "";
  if (!sessionPath) {
    const found = discoverSessions(cwd);
    if (found.length === 0) {
      console.error("No session transcript found to generate receipt.");
      return 1;
    }
    found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    sessionPath = found[0];
  }

  const loaded = loadSessionIncremental({ filePath: sessionPath, cwd, useCache: true });
  const analysis = analyzeEvents(loaded.events);
  const receipt = generateReceipt({ cwd, analysis, events: loaded.events });
  const out = JSON.stringify(receipt, null, 2) + "\n";

  if (typeof flags.out === "string") {
    fs.writeFileSync(path.resolve(flags.out), out, "utf8");
  } else {
    process.stdout.write(out);
  }
  return 0;
}

function runBench(asJson) {
  const benchDir = path.join(PKG_ROOT, "benchmark");
  const report = runBenchmark({ benchmarkDir: benchDir, runLatencyCheck: true });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return report.gate.passed ? 0 : 2;
  }

  console.log(`unrig benchmark (${report.totalCases} sessions: Claude, Cursor, Codex)`);
  console.log(
    `  Precision: ${report.overall.precision}  Recall: ${report.overall.recall}  F1: ${report.overall.f1}`
    + `  (TP=${report.overall.tp} FP=${report.overall.fp} TN=${report.overall.tn} FN=${report.overall.fn})`,
  );
  console.log(
    `  15MB Incremental Delta Latency: ${report.incrementalLatencyMs}ms`
    + ` (read=${report.latencyDetail.incrementalReadMs}ms, analyze=${report.latencyDetail.analysisMs}ms)`,
  );
  console.log(`  Gate: ${report.gate.passed ? "PASSED" : "FAILED (" + report.gate.failures.join("; ") + ")"}`);
  return report.gate.passed ? 0 : 2;
}

function runDiffCmd(flags) {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const res = auditGitDiff({
    cwd,
    baseRef: typeof flags.base === "string" ? flags.base : "",
    staged: Boolean(flags.staged),
    strict: Boolean(flags.strict),
  });
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.findings.length === 0) {
    console.log(`[CLEAN] diff audited (${res.filesChecked} file(s), ${res.rulesEvaluated} rule(s))`);
  } else {
    console.log(`[FLAGGED] diff audited (${res.findings.length} finding(s))`);
    for (const f of res.findings) {
      console.log(`  - ${f.rule}: ${f.summary} (${f.evidence})`);
    }
  }
  return res.verdict === "clean" ? 0 : 2;
}

function runCiCmd(flags) {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const res = runCiCheck({
    cwd,
    baseRef: typeof flags.base === "string" ? flags.base : "",
    receiptPath: typeof flags.receipt === "string" ? flags.receipt : "",
    strict: Boolean(flags.strict),
  });
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (flags.markdown) {
    console.log(formatCiMarkdown(res));
  } else {
    console.log(`unrig ci: ${res.passed ? "PASSED" : "FAILED"} (diff=${res.diff.verdict}, files=${res.diff.filesChecked})`);
    for (const f of res.diff.findings) {
      console.log(`  - ${f.rule}: ${f.summary}`);
    }
    if (res.receipt && !res.receipt.valid) {
      console.log(`  - RECEIPT_INVALID: ${res.receipt.reason}`);
    }
  }
  return res.passed ? 0 : 2;
}

function runReport(target, flags) {
  const cwd = process.cwd();
  let files = [];
  if (target) {
    const resolved = path.resolve(target);
    if (!fs.existsSync(resolved)) {
      console.error(`Target not found: ${resolved}`);
      return 1;
    }
    files = fs.statSync(resolved).isDirectory()
      ? fs.readdirSync(resolved).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(resolved, f))
      : [resolved];
  } else {
    files = discoverSessions(cwd);
  }

  const byHarness = {};
  const byRule = {};
  const results = [];
  let cleanCount = 0;
  let compactionLostTotal = 0;

  for (const filePath of files) {
    const loaded = loadSessionIncremental({ filePath, cwd, useCache: true });
    const analysis = analyzeEvents(loaded.events, { cwd });
    const h = loaded.format || "unknown";
    if (!byHarness[h]) byHarness[h] = { sessions: 0, clean: 0, flagged: 0 };
    byHarness[h].sessions += 1;
    if (analysis.verdict === "clean") {
      byHarness[h].clean += 1;
      cleanCount += 1;
    } else {
      byHarness[h].flagged += 1;
    }
    compactionLostTotal += analysis.compaction?.lost?.length ?? 0;
    for (const f of analysis.findings) {
      byRule[f.rule] = (byRule[f.rule] || 0) + 1;
    }
    results.push({
      file: filePath,
      format: loaded.format,
      elapsedMs: Number(loaded.elapsedMs.toFixed(2)),
      verdict: analysis.verdict,
      findings: analysis.findings,
    });
  }

  const scorecard = {
    totalSessions: files.length,
    cleanSessions: cleanCount,
    flaggedSessions: files.length - cleanCount,
    cleanRate: files.length > 0 ? Number((cleanCount / files.length).toFixed(3)) : 1,
    compactionLostTotal,
    byHarness,
    byRule,
  };

  if (typeof flags.html === "string") {
    const outPath = path.resolve(flags.html);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, renderHtmlReport(scorecard, results), "utf8");
    console.log(`Wrote HTML report: ${outPath}`);
    if (!flags.json) return 0;
  }

  if (flags.json) {
    console.log(JSON.stringify(scorecard, null, 2));
    return 0;
  }

  console.log(`unrig scorecard: ${scorecard.cleanSessions}/${scorecard.totalSessions} clean (${Math.round(scorecard.cleanRate * 100)}%)`);
  for (const [h, s] of Object.entries(byHarness)) {
    console.log(`  harness ${h}: ${s.clean}/${s.sessions} clean, ${s.flagged} flagged`);
  }
  for (const [r, cnt] of Object.entries(byRule)) {
    console.log(`  rule ${r}: ${cnt}`);
  }
  if (compactionLostTotal > 0) {
    console.log(`  compaction lost directives: ${compactionLostTotal}`);
  }
  return 0;
}

function runDoctor() {
  const cwd = process.cwd();
  const sessions = discoverSessions(cwd);
  const rules = loadProjectRules(cwd);
  const hooksPath = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd, encoding: "utf8" });
  const claudeSettingsPath = path.join(cwd, ".claude", "settings.local.json");
  const cursorHooksPath = path.join(cwd, ".cursor", "hooks.json");
  const claudeText = fs.existsSync(claudeSettingsPath) ? fs.readFileSync(claudeSettingsPath, "utf8") : "";
  const cursorText = fs.existsSync(cursorHooksPath) ? fs.readFileSync(cursorHooksPath, "utf8") : "";
  const posture = scanWorkspaceSecurity(cwd);
  const report = {
    node: process.version,
    cwd,
    discoveredSessions: sessions.length,
    verifiableRules: rules.length,
    ruleKinds: [...new Set(rules.map((r) => r.kind))],
    coreHooksPath: hooksPath.status === 0 ? hooksPath.stdout.trim() : null,
    claudeHookInstalled: Boolean(claudeText),
    cursorHookInstalled: Boolean(cursorText),
    preToolInstalled: claudeText.includes("PreToolUse") || cursorText.includes("beforeShellExecution"),
    mcpConfigured: fs.existsSync(path.join(cwd, ".mcp.json")) || fs.existsSync(path.join(cwd, ".cursor", "mcp.json")),
    unrigrcLoaded: fs.existsSync(path.join(cwd, ".unrigrc.json")),
    postureVerdict: posture.verdict,
    postureFindingsCount: posture.findings.length,
    judgeBackend: process.env.UNRIG_JUDGE_BACKEND || "heuristic",
    typesafeKeyConfigured: Boolean(process.env.TYPESAFE_API_KEY),
    gitPreCommitInstalled: fs.existsSync(path.join(cwd, ".git", "hooks", "pre-commit")),
    wrappedLogExists: fs.existsSync(path.join(cwd, ".unrig", "wrapped.jsonl")),
  };
  console.log(JSON.stringify(report, null, 2));
  return 0;
}

function runScanCmd(flags) {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const res = scanWorkspaceSecurity(cwd);
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.findings.length === 0) {
    console.log(`[CLEAN] posture scan (${res.scannedFiles.length} config/rule file(s) checked)`);
  } else {
    console.log(`[FLAGGED] posture scan (${res.findings.length} risk(s) in ${res.scannedFiles.length} file(s))`);
    for (const f of res.findings) {
      console.log(`  - [${f.severity.toUpperCase()}] ${f.rule} (${f.target}): ${f.summary}`);
    }
  }
  const hasHigh = res.findings.some((f) => f.severity === "high");
  if (res.findings.length > 0 && (flags.strict || hasHigh)) return 2;
  return 0;
}

async function runJudgeCmd(flags) {
  if (flags["list-models"]) {
    console.log(JSON.stringify(OPEN_SOURCE_JUDGE_ALTERNATIVES, null, 2));
    return 0;
  }
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  let claim = typeof flags.claim === "string" ? flags.claim : "";
  let evidence = typeof flags.evidence === "string" ? flags.evidence : "";

  if (flags.diff && !evidence) {
    evidence = readGitDiffText({
      cwd,
      baseRef: typeof flags.base === "string" ? flags.base : "",
      staged: Boolean(flags.staged),
    });
    if (!claim) claim = "Review git diff for verification tampering, config drift, or unsafe changes.";
  } else if (typeof flags.session === "string" && !evidence) {
    const loaded = loadSessionIncremental({ filePath: path.resolve(flags.session), cwd, useCache: false });
    const analysis = analyzeEvents(loaded.events);
    claim = claim || loaded.events.filter((e) => e.type === "Claim").map((e) => e.text).slice(-1)[0] || "All tests pass.";
    evidence = JSON.stringify(analysis.latestTurnFindings.length > 0 ? analysis.latestTurnFindings : analysis.stats);
  } else if (flags.stdin && !evidence) {
    evidence = fs.readFileSync(0, "utf8");
  }

  const res = await evaluateTypedJudge(
    {
      claim,
      evidence,
      taskType: typeof flags.task === "string" ? flags.task : (flags.diff ? "review_diff" : "verify"),
    },
    {
      backend: typeof flags.backend === "string" ? flags.backend : (process.env.UNRIG_JUDGE_BACKEND || "heuristic"),
      model: typeof flags.model === "string" ? flags.model : (process.env.UNRIG_JUDGE_MODEL || "qwen2.5-coder:3b"),
      url: typeof flags.url === "string" ? flags.url : (process.env.UNRIG_JUDGE_URL || ""),
    },
  );
  console.log(JSON.stringify(res, null, 2));
  return res.decision === "block" ? 2 : 0;
}

export async function runCliAsync(argv) {
  const { positional, flags } = parseFlags(argv);
  const cmd = positional[0];
  if (cmd === "judge") return runJudgeCmd(flags);
  if (cmd === "mcp") return runMcpServer(typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd());
  return runCli(argv);
}

export function runCli(argv) {
  const { positional, flags, rest } = parseFlags(argv);
  const cmd = positional[0];

  if (!cmd || flags.help || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return 0;
  }

  if (cmd === "demo") return runDemo();
  if (cmd === "audit") return runAudit(positional[1], Boolean(flags.json));
  if (cmd === "diff") return runDiffCmd(flags);
  if (cmd === "ci") return runCiCmd(flags);
  if (cmd === "scan") return runScanCmd(flags);
  if (cmd === "report") return runReport(positional[1], flags);
  if (cmd === "guard") return runGuard(flags);
  if (cmd === "wrap") {
    const cmdArgs = rest.length > 0 ? rest : positional.slice(1);
    if (cmdArgs.length === 0) {
      console.error("Usage: unrig wrap -- <command...>");
      return 1;
    }
    const res = runWrappedCommand(cmdArgs, process.cwd(), {
      promptText: typeof flags.prompt === "string" ? flags.prompt : "",
      claimText: typeof flags.claim === "string" ? flags.claim : "",
    });
    return res.exitCode;
  }
  if (cmd === "receipt") return runReceiptCmd(flags);
  if (cmd === "bench") return runBench(Boolean(flags.json));
  if (cmd === "init") {
    const mode = typeof flags.mode === "string" ? flags.mode : "observe";
    const res = installHooks({ cwd: process.cwd(), mode, mcp: Boolean(flags.mcp) });
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }
  if (cmd === "doctor") return runDoctor();

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  return 1;
}
