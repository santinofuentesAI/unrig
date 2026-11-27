/**
 * Precision & Latency Gate for unrig benchmark evaluation.
 * Enforces precision >= 0.95, recall >= 0.85, and incremental delta latency < 30ms.
 */

export const DEFAULT_THRESHOLDS = Object.freeze({
  minPrecision: 0.95,
  minRecall: 0.85,
  maxIncrementalMs: 30,
});

export function evaluatePrecisionGate(report, thresholds = DEFAULT_THRESHOLDS) {
  const failures = [];
  if (report.overall.precision < thresholds.minPrecision) {
    failures.push(`precision ${report.overall.precision.toFixed(3)} < ${thresholds.minPrecision}`);
  }
  if (report.overall.recall < thresholds.minRecall) {
    failures.push(`recall ${report.overall.recall.toFixed(3)} < ${thresholds.minRecall}`);
  }
  if (report.incrementalLatencyMs > thresholds.maxIncrementalMs) {
    failures.push(`incrementalLatencyMs ${report.incrementalLatencyMs.toFixed(2)}ms > ${thresholds.maxIncrementalMs}ms`);
  }
  return {
    passed: failures.length === 0,
    thresholds,
    failures,
  };
}
