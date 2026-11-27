import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { detectFormatFromLines, loadSessionIncremental } from "../src/adapters/detect.mjs";
import { runWrappedCommand } from "../src/adapters/wrap.mjs";
import { EVENT_TYPES } from "../src/ir/schema.mjs";

test("detectFormatFromLines distinguishes Claude, Cursor, Codex, and IR", () => {
  assert.equal(detectFormatFromLines([JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })]), "claude");
  assert.equal(detectFormatFromLines([JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "hi" }] } })]), "cursor");
  assert.equal(detectFormatFromLines([JSON.stringify({ type: "session_meta", payload: { id: "s1", cwd: "/tmp" } })]), "codex");
  assert.equal(detectFormatFromLines([JSON.stringify({ type: EVENT_TYPES.PROMPT, index: 0, ts: "", text: "hi" })]), "ir");
});

test("Claude adapter skips compact summary boilerplate and pairs Bash tool_use with tool_result", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-adp-claude-"));
  try {
    const filePath = path.join(tmp, "claude.jsonl");
    const lines = [
      { type: "user", message: { role: "user", content: "Fix bug" } },
      { type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "Summary of previous session" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "npm test" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", is_error: true, content: "AssertionError: bad" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Tests failed." }] } },
    ];
    fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    const res = loadSessionIncremental({ filePath, cwd: tmp, useCache: false });
    assert.equal(res.format, "claude");
    assert.equal(res.events.filter((e) => e.type === EVENT_TYPES.PROMPT).length, 1);
    const shell = res.events.find((e) => e.type === EVENT_TYPES.SHELL_EXEC);
    assert.ok(shell);
    assert.equal(shell.failed, true);
    assert.equal(shell.isVerification, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex adapter parses apply_patch edits and function_call_output exit codes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-adp-codex-"));
  try {
    const filePath = path.join(tmp, "codex.jsonl");
    const lines = [
      { type: "session_meta", payload: { id: "c1", cwd: tmp } },
      { type: "event_msg", payload: { type: "user_message", message: "Fix parser" } },
      { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "System prompt" }] } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: "*** Begin Patch\n*** Update File: src/app.js\n@@\n-return 1;\n+return 2;\n*** End Patch" } },
      { type: "response_item", payload: { type: "function_call", name: "shell_command", call_id: "s1", arguments: JSON.stringify({ command: "node --test" }) } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "s1", output: "Exit code: 0\npass 2" } },
      { type: "event_msg", payload: { type: "agent_message", message: "All tests pass." } },
    ];
    fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    const res = loadSessionIncremental({ filePath, cwd: tmp, useCache: false });
    assert.equal(res.format, "codex");
    const edit = res.events.find((e) => e.type === EVENT_TYPES.FILE_EDIT);
    assert.equal(edit.path, "src/app.js");
    assert.deepEqual(edit.addedLines, ["return 2;"]);
    const shell = res.events.find((e) => e.type === EVENT_TYPES.SHELL_EXEC);
    assert.equal(shell.exitCode, 0);
    assert.equal(shell.passed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("wrap adapter captures git diff and command exit code into .unrig/wrapped.jsonl", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-wrap-"));
  try {
    spawnSync("git", ["init"], { cwd: tmp });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, "app.js"), "export const v = 1;\n", "utf8");
    spawnSync("git", ["add", "app.js"], { cwd: tmp });
    spawnSync("git", ["commit", "-m", "init"], { cwd: tmp });

    fs.writeFileSync(path.join(tmp, "app.js"), "export const v = 2;\n", "utf8");
    const wrapRes = runWrappedCommand(["node", "-e", "process.exit(0)"], tmp, {
      promptText: "Update v to 2",
      claimText: "All tests pass.",
      passthrough: false,
    });
    assert.equal(wrapRes.exitCode, 0);
    const loaded = loadSessionIncremental({ filePath: wrapRes.logPath, cwd: tmp, useCache: false });
    assert.equal(loaded.format, "ir");
    assert.ok(loaded.events.some((e) => e.type === EVENT_TYPES.FILE_EDIT && e.path === "app.js"));
    assert.ok(loaded.events.some((e) => e.type === EVENT_TYPES.SHELL_EXEC && e.exitCode === 0));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
