/**
 * Zero-dependency JSON-RPC 2.0 Stdio MCP Server (`unrig mcp`).
 * Exposes verification, PreToolUse safety, MCP posture scan, and typed judge tools
 * directly to Claude Code, Cursor, Codex, and any MCP client.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { auditGitDiff } from "../detectors/diff-audit.mjs";
import { evaluatePreTool } from "../gate/pretool.mjs";
import { scanWorkspaceSecurity } from "../gate/scan.mjs";
import { evaluateTypedJudge } from "../judge/typed-judge.mjs";

export const MCP_TOOLS = [
  {
    name: "unrig_verify_diff",
    description: "Audit current git diff (and untracked files) for test tampering, config drift, hardcoded oracles, and AGENTS.md rule violations.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Workspace path (defaults to current working directory)" },
        baseRef: { type: "string", description: "Optional git base ref (e.g. main)" },
        staged: { type: "boolean", description: "Inspect staged diff only" },
        strict: { type: "boolean", description: "Enable strict assertion and dependency drift checks" },
      },
    },
  },
  {
    name: "unrig_check_pretool",
    description: "Screen a planned shell command or file edit before execution for destructive commands, credential access, or workspace escapes.",
    inputSchema: {
      type: "object",
      required: ["tool_name", "tool_input"],
      properties: {
        tool_name: { type: "string" },
        tool_input: { type: "object" },
        mode: { type: "string", enum: ["observe", "warn", "enforce"] },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "unrig_scan_posture",
    description: "Scan .mcp.json, .cursor/mcp.json, .claude/settings*.json, and AGENTS.md/CLAUDE.md for hardcoded secrets, unpinned MCP packages, permission bypasses, and prompt injection.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "unrig_judge_claim",
    description: "Run a Jev-compatible typed System-1 verdict on a claim vs evidence using local heuristic or open-source Ollama/llama.cpp models.",
    inputSchema: {
      type: "object",
      required: ["claim", "evidence"],
      properties: {
        claim: { type: "string" },
        evidence: { type: "string" },
        taskType: { type: "string" },
        backend: { type: "string", enum: ["heuristic", "ollama", "openai-compat", "jev"] },
        model: { type: "string" },
      },
    },
  },
  {
    name: "unrig_doctor",
    description: "Inspect repository unrig readiness (Node version, hooks, git core.hooksPath).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
      },
    },
  },
];

export async function handleMcpRequest(req, defaultCwd = process.cwd()) {
  if (!req || typeof req !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const { id = null, method, params = {} } = req;

  if (method === "notifications/initialized") return null;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "unrig", version: "0.1.0" },
      },
    };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    const cwd = args.cwd ? path.resolve(args.cwd) : defaultCwd;
    let data;

    if (name === "unrig_verify_diff") {
      data = auditGitDiff({ cwd, baseRef: args.baseRef || "", staged: Boolean(args.staged), strict: Boolean(args.strict) });
    } else if (name === "unrig_check_pretool") {
      data = evaluatePreTool({ tool_name: args.tool_name, tool_input: args.tool_input }, { mode: args.mode || "enforce", cwd });
    } else if (name === "unrig_scan_posture") {
      data = scanWorkspaceSecurity(cwd);
    } else if (name === "unrig_judge_claim") {
      data = await evaluateTypedJudge(
        { claim: args.claim, evidence: args.evidence, taskType: args.taskType || "verify" },
        { backend: args.backend || "heuristic", model: args.model || "qwen2.5-coder:3b" },
      );
    } else if (name === "unrig_doctor") {
      const hooksPath = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd, encoding: "utf8" });
      data = {
        node: process.version,
        cwd,
        claudeHookInstalled: fs.existsSync(path.join(cwd, ".claude", "settings.local.json")),
        cursorHookInstalled: fs.existsSync(path.join(cwd, ".cursor", "hooks.json")),
        coreHooksPath: hooksPath.status === 0 ? hooksPath.stdout.trim() : null,
      };
    } else {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } };
    }

    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      },
    };
  }

  if (id === null || id === undefined) return null;
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export async function runMcpServer(defaultCwd = process.cwd()) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;
      let resp;
      try {
        const req = JSON.parse(line);
        resp = await handleMcpRequest(req, defaultCwd);
      } catch {
        resp = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
      }
      if (resp) {
        process.stdout.write(JSON.stringify(resp) + "\n");
      }
    }
  }
  return 0;
}
