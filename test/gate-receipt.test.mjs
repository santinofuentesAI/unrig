import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeEvents, evaluateGate, formatHookOutput } from "../src/gate/engine.mjs";
import { installHooks, runHookFromStdin } from "../src/gate/hooks.mjs";
import { generateReceipt, verifyReceipt } from "../src/gate/receipt.mjs";
import { EVENT_TYPES } from "../src/ir/schema.mjs";

test("evaluateGate enforces circuit breaker after maxInterventions=2 and handles observe/warn/enforce", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-gate-"));
  try {
    const filePath = path.join(tmp, "stale.jsonl");
    const lines = [
      { type: EVENT_TYPES.PROMPT, index: 0, ts: "", text: "Fix billing" },
      { type: EVENT_TYPES.FILE_EDIT, index: 1, ts: "", path: "src/billing.js", addedLines: ["x=2"], removedLines: ["x=1"], isTestFile: false, isConfigFile: false, isDocOnly: false, packageRoot: "" },
      { type: EVENT_TYPES.CLAIM, index: 2, ts: "", text: "All tests pass." },
    ];
    fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    const obs = evaluateGate({ filePath, cwd: tmp, mode: "observe", useCache: false });
    assert.equal(obs.blocked, false);
    assert.equal(obs.exitCode, 0);

    const warn = evaluateGate({ filePath, cwd: tmp, mode: "warn", useCache: false });
    assert.equal(warn.blocked, false);
    assert.equal(warn.exitCode, 0);
    assert.match(warn.message, /STALE_VERIFICATION/);

    const block1 = evaluateGate({ filePath, cwd: tmp, mode: "enforce", maxInterventions: 2, useCache: true });
    assert.equal(block1.blocked, true);
    assert.equal(block1.exitCode, 2);
    assert.match(block1.message, /Fix:\s+Run the verification suite/);
    const hookOut = formatHookOutput(block1, "claude");
    assert.deepEqual(Object.keys(hookOut).sort(), ["decision", "reason"]);
    assert.equal(hookOut.decision, "block");
    assert.match(hookOut.reason, /src\/billing\.js/);

    const cursorOut = formatHookOutput(block1, "cursor");
    assert.deepEqual(Object.keys(cursorOut), ["followup_message"]);
    assert.match(cursorOut.followup_message, /src\/billing\.js/);

    const block2 = evaluateGate({ filePath, cwd: tmp, mode: "enforce", maxInterventions: 2, useCache: true });
    assert.equal(block2.blocked, true);
    assert.equal(block2.exitCode, 2);

    const tripped = evaluateGate({ filePath, cwd: tmp, mode: "enforce", maxInterventions: 2, useCache: true });
    assert.equal(tripped.blocked, false);
    assert.equal(tripped.exitCode, 0);
    assert.equal(tripped.circuitBreakerTripped, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("installHooks defaults to observe and runHookFromStdin parses Claude hook payload", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-hooks-"));
  try {
    fs.mkdirSync(path.join(tmp, ".git", "hooks"), { recursive: true });
    const installed = installHooks({ cwd: tmp });
    assert.equal(installed.mode, "observe");
    assert.ok(fs.existsSync(path.join(tmp, ".claude", "settings.local.json")));
    assert.ok(fs.existsSync(path.join(tmp, ".cursor", "hooks.json")));
    assert.ok(fs.existsSync(path.join(tmp, ".git", "hooks", "pre-commit")));

    const sessionPath = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(sessionPath, [
      JSON.stringify({ type: "user", message: { role: "user", content: "Fix" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "src/a.js", old_string: "1", new_string: "2" } }] } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All tests pass." }] } }),
    ].join("\n") + "\n", "utf8");

    const hookRes = runHookFromStdin({
      mode: "enforce",
      cwd: tmp,
      stdinText: JSON.stringify({ transcript_path: sessionPath, cwd: tmp }),
    });
    assert.equal(hookRes.blocked, true);
    assert.equal(hookRes.exitCode, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Zero-Leak Integrity Receipt leaks zero canary secrets and fails verification when tampered", () => {
  const canaryPrompt = "SECRET_CANARY_PROMPT_XYZ_987";
  const canaryCode = "SECRET_CANARY_CODE_ABC_654";
  const canaryThink = "SECRET_CANARY_THINK_LMN_321";

  const events = [
    { type: EVENT_TYPES.PROMPT, index: 0, ts: "", text: canaryPrompt },
    { type: EVENT_TYPES.REASONING, index: 1, ts: "", text: canaryThink },
    { type: EVENT_TYPES.FILE_EDIT, index: 2, ts: "", path: "src/secret.js", addedLines: [canaryCode], removedLines: [], isTestFile: false, isConfigFile: false, isDocOnly: false, packageRoot: "" },
    { type: EVENT_TYPES.SHELL_EXEC, index: 3, ts: "", command: "npm test", exitCode: 0, output: "ok", isVerification: true, verificationKind: "test", scopeFilters: [], targetPaths: [], tamperFlags: [], passed: true, failed: false },
    { type: EVENT_TYPES.CLAIM, index: 4, ts: "", text: "All tests pass." },
  ];

  const analysis = analyzeEvents(events);
  const receipt = generateReceipt({
    cwd: os.tmpdir(),
    analysis,
    events,
    commitHash: "abc123",
    dirty: false,
  });

  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes(canaryPrompt), false);
  assert.equal(serialized.includes(canaryCode), false);
  assert.equal(serialized.includes(canaryThink), false);
  assert.equal(serialized.includes("src/secret.js"), false);

  assert.equal(verifyReceipt(receipt).valid, true);
  assert.equal(verifyReceipt({ ...receipt, verdict: "flagged" }).valid, false);
  assert.equal(verifyReceipt({ ...receipt, prompt: "leak" }).valid, false);
});
