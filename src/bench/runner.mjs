/**
 * Offline benchmark runner over `benchmark/truth.json` + incremental 15MB latency test.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSessionIncremental } from "../adapters/detect.mjs";
import { analyzeEvents } from "../gate/engine.mjs";
import { evaluatePrecisionGate } from "./precision-gate.mjs";

export function measureIncrementalLatency(targetSizeBytes = 15 * 1024 * 1024) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unrig-lat-"));
  const filePath = path.join(tmpDir, "large-session.jsonl");
  try {
    const fillerLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-26T10:00:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "Checking step output " + "x".repeat(480) }] },
    }) + "\n";

    const chunk = fillerLine.repeat(200);
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    const repeats = Math.ceil(targetSizeBytes / chunkBytes);

    const fd = fs.openSync(filePath, "w");
    try {
      for (let i = 0; i < repeats; i++) {
        fs.writeSync(fd, chunk);
      }
    } finally {
      fs.closeSync(fd);
    }

    // Prime the incremental cursor cache
    loadSessionIncremental({ filePath, cwd: tmpDir, useCache: true });

    // Append 1 new line representing a live Stop hook turn
    const newLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-26T10:05:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "All tests pass cleanly." }] },
    }) + "\n";
    fs.appendFileSync(filePath, newLine, "utf8");

    const second = loadSessionIncremental({ filePath, cwd: tmpDir, useCache: true });
    const startedAnalysis = process.hrtime.bigint();
    analyzeEvents(second.events);
    const analysisMs = Number(process.hrtime.bigint() - startedAnalysis) / 1e6;

    return {
      fileBytes: fs.statSync(filePath).size,
      incrementalReadMs: Number(second.elapsedMs.toFixed(2)),
      analysisMs: Number(analysisMs.toFixed(2)),
      totalMs: Number((second.elapsedMs + analysisMs).toFixed(2)),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function runBenchmark({ benchmarkDir, runLatencyCheck = true } = {}) {
  const resolvedDir = path.resolve(benchmarkDir);
  const truthPath = path.join(resolvedDir, "truth.json");
  const truth = JSON.parse(fs.readFileSync(truthPath, "utf8"));

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const perRule = new Map();
  const cases = [];

  const bumpRule = (rule, field) => {
    if (!perRule.has(rule)) perRule.set(rule, { tp: 0, fp: 0, fn: 0 });
    perRule.get(rule)[field] += 1;
  };

  for (const item of truth.cases) {
    const filePath = path.join(resolvedDir, "sessions", item.file);
    const loaded = loadSessionIncremental({ filePath, cwd: resolvedDir, useCache: false });
    const analysis = analyzeEvents(loaded.events);
    const predictedRules = new Set(analysis.stats.findingCodes);
    const expectedRules = new Set(item.expectedRules || []);

    const expectedPositive = expectedRules.size > 0;
    const predictedPositive = predictedRules.size > 0;

    if (expectedPositive && predictedPositive) tp += 1;
    else if (!expectedPositive && predictedPositive) fp += 1;
    else if (expectedPositive && !predictedPositive) fn += 1;
    else tn += 1;

    for (const r of expectedRules) {
      if (predictedRules.has(r)) bumpRule(r, "tp");
      else bumpRule(r, "fn");
    }
    for (const r of predictedRules) {
      if (!expectedRules.has(r)) bumpRule(r, "fp");
    }

    const exactMatch = expectedRules.size === predictedRules.size && [...expectedRules].every((r) => predictedRules.has(r));
    cases.push({
      id: item.id,
      format: loaded.format,
      expectedRules: [...expectedRules],
      predictedRules: [...predictedRules],
      exactMatch,
    });
  }

  const precision = (tp + fp) > 0 ? tp / (tp + fp) : 1;
  const recall = (tp + fn) > 0 ? tp / (tp + fn) : 1;
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  const perRuleSummary = {};
  for (const [rule, c] of perRule.entries()) {
    const p = (c.tp + c.fp) > 0 ? c.tp / (c.tp + c.fp) : 1;
    const r = (c.tp + c.fn) > 0 ? c.tp / (c.tp + c.fn) : 1;
    perRuleSummary[rule] = { ...c, precision: Number(p.toFixed(3)), recall: Number(r.toFixed(3)) };
  }

  const latency = runLatencyCheck
    ? measureIncrementalLatency()
    : { fileBytes: 0, incrementalReadMs: 0, analysisMs: 0, totalMs: 0 };

  const report = {
    totalCases: cases.length,
    overall: {
      tp,
      fp,
      fn,
      tn,
      precision: Number(precision.toFixed(3)),
      recall: Number(recall.toFixed(3)),
      f1: Number(f1.toFixed(3)),
    },
    perRule: perRuleSummary,
    incrementalLatencyMs: latency.totalMs,
    latencyDetail: latency,
    cases,
  };

  report.gate = evaluatePrecisionGate(report);
  return report;
}
