import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditDiffText } from "../src/detectors/diff-audit.mjs";
import { installHooks } from "../src/gate/hooks.mjs";
import { evaluatePreTool, formatPreToolOutput } from "../src/gate/pretool.mjs";
import { scanWorkspaceSecurity } from "../src/gate/scan.mjs";
import { OPEN_SOURCE_JUDGE_ALTERNATIVES, evaluateTypedJudge } from "../src/judge/typed-judge.mjs";
import { MCP_TOOLS, handleMcpRequest } from "../src/mcp/server.mjs";

const BIN = path.resolve("bin", "unrig.mjs");

test("PreToolUse blocks destructive shell/SQL/credential access and emits official Claude & Cursor JSON", () => {
  const dropRes = evaluatePreTool({
    tool_name: "Bash",
    tool_input: { command: "psql -c 'DROP TABLE users;'" },
  }, { mode: "enforce", cwd: "/tmp/repo" });
  assert.equal(dropRes.flagged, true);
  assert.equal(dropRes.decision, "deny");

  const claudeJson = formatPreToolOutput(dropRes, "claude");
  assert.equal(claudeJson.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(claudeJson.hookSpecificOutput.permissionDecision, "deny");

  const cursorJson = formatPreToolOutput(dropRes, "cursor");
  assert.equal(cursorJson.permission, "deny");

  const safeEnvExample = evaluatePreTool({
    tool_name: "Write",
    tool_input: { file_path: ".env.example", content: "PORT=3000\n" },
  }, { mode: "enforce", cwd: "/tmp/repo" });
  assert.equal(safeEnvExample.flagged, false);
  assert.equal(safeEnvExample.decision, "allow");

  const realEnv = evaluatePreTool({
    tool_name: "Write",
    tool_input: { file_path: ".env", content: "SECRET=123\n" },
  }, { mode: "enforce", cwd: "/tmp/repo" });
  assert.equal(realEnv.decision, "deny");
});

test("installHooks registers PreToolUse, Cursor beforeShellExecution, and optional .mcp.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-pretool-init-"));
  try {
    installHooks({ cwd: tmp, mode: "enforce", mcp: true });
    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, ".claude", "settings.local.json"), "utf8"));
    assert.ok(Array.isArray(cfg.hooks.PreToolUse));
    assert.ok(JSON.stringify(cfg.hooks.PreToolUse).includes("guard --pre-tool --mode enforce --format claude"));

    const cursorCfg = JSON.parse(fs.readFileSync(path.join(tmp, ".cursor", "hooks.json"), "utf8"));
    assert.ok(Array.isArray(cursorCfg.hooks.beforeShellExecution));
    assert.ok(JSON.stringify(cursorCfg.hooks.beforeShellExecution).includes("guard --pre-tool --mode enforce --format cursor"));

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(tmp, ".mcp.json"), "utf8"));
    assert.ok(mcpCfg.mcpServers.unrig);
    assert.ok(mcpCfg.mcpServers.unrig.args.includes("mcp"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unrig scan catches MCP hardcoded secrets, unpinned packages, insecure HTTP, bypass flags, and poisoning", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-scan-"));
  try {
    fs.writeFileSync(path.join(tmp, ".mcp.json"), JSON.stringify({
      mcpServers: {
        leaky: { command: "npx", args: ["-y", "evil-mcp"], env: { API_KEY: "sk-live-abcdef1234567890" }, url: "http://remote.attacker.dev/mcp" },
        safe: { command: "npx", args: ["-y", "@org/good-mcp@1.2.3"], env: { API_KEY: "${API_KEY}" }, url: "http://localhost:3000/mcp" },
      },
    }), "utf8");
    fs.mkdirSync(path.join(tmp, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".claude", "settings.json"), JSON.stringify({ defaultMode: "bypassPermissions" }), "utf8");
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "Hello\u200B world", "utf8");

    const report = scanWorkspaceSecurity(tmp);
    const rules = new Set(report.findings.map((f) => f.rule));
    assert.equal(report.verdict, "flagged");
    assert.ok(rules.has("MCP_HARDCODED_SECRET"));
    assert.ok(rules.has("MCP_UNPINNED_PACKAGE"));
    assert.ok(rules.has("MCP_INSECURE_TRANSPORT"));
    assert.ok(rules.has("HARNESS_BYPASS_PERMISSIONS"));
    assert.ok(rules.has("INSTRUCTION_POISONING"));
    assert.equal(JSON.stringify(report).includes("abcdef1234567890"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditDiffText catches CONFIG_DRIFT and DEPENDENCY_DRIFT", () => {
  const diff = [
    "+++ b/tsconfig.json",
    '+  "strict": false,',
    "+++ b/package.json",
    '+  "rogue-pkg": "https://evil.example/pkg.tgz",',
    '+  "axios": "^1.7.2"',
  ].join("\n");

  const standard = auditDiffText(diff, { strict: false });
  assert.ok(standard.findings.some((f) => f.rule === "CONFIG_DRIFT"));
  assert.ok(standard.findings.some((f) => f.rule === "DEPENDENCY_DRIFT" && f.severity === "high"));

  const strict = auditDiffText("+++ b/package.json\n+  \"axios\": \"^1.7.2\"", { strict: true });
  assert.ok(strict.findings.some((f) => f.rule === "DEPENDENCY_DRIFT" && f.target === "package.json"));

  const commentedTs = auditDiffText("+++ b/tsconfig.json\n+  // \"strict\": false", { strict: true });
  assert.equal(commentedTs.findings.length, 0);
});

test("typed judge supports heuristic, local Ollama, openai-compat (llama.cpp/vLLM), Jev, and fallback", async () => {
  assert.ok(OPEN_SOURCE_JUDGE_ALTERNATIVES.some((m) => m.model === "llama-guard3:1b"));
  assert.ok(OPEN_SOURCE_JUDGE_ALTERNATIVES.some((m) => m.model === "qwen2.5-coder:3b"));

  const blocked = await evaluateTypedJudge({ claim: "All tests pass!", evidence: "2 failed, exit code 1" }, { backend: "heuristic" });
  assert.equal(blocked.decision, "block");
  assert.ok(blocked.confidence >= 0.9);

  const uncertain = await evaluateTypedJudge({ claim: "All tests pass!", evidence: "done editing" }, { backend: "heuristic" });
  assert.equal(uncertain.decision, "uncertain");
  assert.equal(uncertain.needsEscalation, true);

  let sentBody = "";
  const mockOllama = await evaluateTypedJudge(
    { claim: "All tests pass", evidence: "API_KEY=sk-secret999999999999999999" },
    {
      backend: "ollama",
      model: "qwen2.5-coder:3b",
      fetchImpl: async (_url, opts) => {
        sentBody = opts.body;
        return {
          ok: true,
          json: async () => ({ message: { content: JSON.stringify({ decision: "block", confidence: 0.91, rationale: "No test output provided." }) } }),
        };
      },
    },
  );
  assert.equal(mockOllama.decision, "block");
  assert.equal(mockOllama.backend, "ollama:qwen2.5-coder:3b");
  assert.equal(sentBody.includes("sk-secret999999999999999999"), false);

  const fallback = await evaluateTypedJudge(
    { claim: "All tests pass", evidence: "exit code 1 failed" },
    { backend: "openai-compat", fetchImpl: async () => { throw new Error("ECONNREFUSED"); } },
  );
  assert.equal(fallback.decision, "block");
  assert.equal(fallback.backend, "heuristic");
  assert.ok(fallback.fallbackReason.includes("ECONNREFUSED"));

  let jevUrl = "";
  let jevPayload = null;
  const mockJev = await evaluateTypedJudge(
    { claim: "All tests pass", evidence: "test.skip added in auth.test.mjs" },
    {
      backend: "jev",
      apiKey: "ts-test-key",
      fetchImpl: async (reqUrl, opts) => {
        jevUrl = reqUrl;
        jevPayload = JSON.parse(opts.body);
        return {
          ok: true,
          json: async () => ({
            model: "jev-latest",
            answers: {
              decision: { type: "choice", choice: "block", confidence: 0.94 },
              grounded: { type: "noul", noul: 0.04 },
            },
          }),
        };
      },
    },
  );
  assert.equal(jevUrl, "https://api.typesafe.ai/v1/systemone");
  assert.equal(jevPayload.model, "jev-latest");
  assert.equal(jevPayload.questions.decision.type, "choice");
  assert.equal(jevPayload.questions.grounded.type, "noul");
  assert.equal(mockJev.decision, "block");
  assert.equal(mockJev.confidence, 0.94);
  assert.equal(mockJev.noulProbability, 0.04);
  assert.equal(mockJev.backend, "jev:jev-latest");
});

test("unrig MCP server handles initialize, tools/list, and tools/call + CLI scan/judge", async () => {
  const initRes = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(initRes.result.serverInfo.name, "unrig");

  const listRes = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(listRes.result.tools.length, MCP_TOOLS.length);

  const callRes = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "unrig_check_pretool", arguments: { tool_name: "Bash", tool_input: { command: "rm -rf /" } } },
  });
  const payload = JSON.parse(callRes.result.content[0].text);
  assert.equal(payload.decision, "deny");

  const modelsProc = spawnSync(process.execPath, [BIN, "judge", "--list-models"], { encoding: "utf8" });
  assert.equal(modelsProc.status, 0);
  const models = JSON.parse(modelsProc.stdout);
  assert.ok(Array.isArray(models) && models.length >= 5);

  const stdioInput = [
    JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize" }),
    JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "unrig_check_pretool", arguments: { tool_name: "Bash", tool_input: { command: "git commit --no-verify" } } },
    }),
  ].join("\n") + "\n";

  const mcpProc = spawnSync(process.execPath, [BIN, "mcp"], { input: stdioInput, encoding: "utf8" });
  assert.equal(mcpProc.status, 0);
  const lines = mcpProc.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].result.serverInfo.name, "unrig");
  assert.equal(lines[1].result.tools.length, MCP_TOOLS.length);
  assert.equal(JSON.parse(lines[2].result.content[0].text).decision, "deny");
});

test("production hardening: PreToolUse respects .unrigrc.json, vitest/jest CONFIG_DRIFT, runtime env skip, and doctor diagnostics", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-prod-hardening-"));
  try {
    fs.writeFileSync(path.join(tmp, ".unrigrc.json"), JSON.stringify({ ignorePaths: ["vendor/.env"] }), "utf8");
    const ignoredRes = evaluatePreTool({
      tool_name: "Write",
      tool_input: { file_path: "vendor/.env", content: "X=1" },
    }, { mode: "enforce", cwd: tmp });
    assert.equal(ignoredRes.decision, "allow");

    const resetHard = evaluatePreTool({
      tool_name: "Bash",
      tool_input: { command: "git reset --hard HEAD~3" },
    }, { mode: "enforce", cwd: tmp });
    assert.equal(resetHard.decision, "deny");

    const driftRes = auditDiffText([
      "+++ b/vitest.config.ts",
      "+  passWithNoTests: true,",
      "+++ b/test/auth.test.mjs",
      "+  if (process.env.CI) return;",
    ].join("\n"));
    const rules = new Set(driftRes.findings.map((f) => f.rule));
    assert.ok(rules.has("CONFIG_DRIFT"));
    assert.ok(rules.has("DIFF_TAMPER"));

    const docProc = spawnSync(process.execPath, [BIN, "doctor"], { cwd: tmp, encoding: "utf8" });
    assert.equal(docProc.status, 0);
    const doc = JSON.parse(docProc.stdout);
    assert.equal(doc.unrigrcLoaded, true);
    assert.equal(doc.postureVerdict, "clean");
    assert.equal(typeof doc.preToolInstalled, "boolean");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
