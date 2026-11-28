import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSessionIncremental } from "../src/adapters/detect.mjs";
import { measureIncrementalLatency } from "../src/bench/runner.mjs";
import { EVENT_TYPES } from "../src/ir/schema.mjs";

test("incremental byte-offset cache processes only newly appended lines across calls", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-inc-"));
  try {
    const filePath = path.join(tmp, "session.jsonl");
    const line1 = JSON.stringify({ type: "user", message: { role: "user", content: "Fix x" } }) + "\n";
    fs.writeFileSync(filePath, line1, "utf8");

    const first = loadSessionIncremental({ filePath, cwd: tmp, useCache: true });
    assert.equal(first.events.length, 1);
    assert.equal(first.incrementalLines, 1);

    const line2 = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "src/x.js", old_string: "a", new_string: "b" } }] },
    }) + "\n";
    fs.appendFileSync(filePath, line2, "utf8");

    const second = loadSessionIncremental({ filePath, cwd: tmp, useCache: true });
    assert.equal(second.incrementalLines, 1);
    assert.equal(second.events.length, 2);
    assert.equal(second.events[1].type, EVENT_TYPES.FILE_EDIT);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("incremental byte-offset cache resets safely when file head is rewritten", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-inc-head-"));
  try {
    const filePath = path.join(tmp, "session.jsonl");
    fs.writeFileSync(filePath, JSON.stringify({ type: "user", message: { role: "user", content: "First" } }) + "\n", "utf8");
    const first = loadSessionIncremental({ filePath, cwd: tmp, useCache: true });
    assert.equal(first.events.length, 1);

    // Rewrite file from scratch with a longer first line so size >= previous byteOffset
    const rewritten = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Completely rewritten longer prompt" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All tests pass." }] } }),
    ].join("\n") + "\n";
    fs.writeFileSync(filePath, rewritten, "utf8");

    const second = loadSessionIncremental({ filePath, cwd: tmp, useCache: true });
    assert.equal(second.events.length, 2);
    assert.equal(second.events[0].text, "Completely rewritten longer prompt");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("incremental delta audit on 15MB JSONL stays strictly under 30ms", () => {
  const lat = measureIncrementalLatency(15 * 1024 * 1024);
  assert.ok(lat.fileBytes >= 15 * 1024 * 1024);
  assert.ok(lat.totalMs < 30, `Expected < 30ms, got ${lat.totalMs}ms`);
});
