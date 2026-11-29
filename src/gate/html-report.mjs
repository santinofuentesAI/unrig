/**
 * Self-contained Forensic Paper HTML Report generator (`unrig report --html`).
 * Zero external dependencies, zero CDNs, strict HTML escaping.
 */

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderHtmlReport(scorecard, results) {
  const cleanPct = Math.round((scorecard.cleanRate ?? 1) * 100);
  const harnessRows = Object.entries(scorecard.byHarness || {})
    .map(([h, s]) => {
      const pct = s.sessions > 0 ? Math.round((s.clean / s.sessions) * 100) : 100;
      return `<tr><td><code>${escapeHtml(h)}</code></td><td>${s.sessions}</td><td>${s.clean}</td><td>${s.flagged}</td><td><strong>${pct}%</strong></td></tr>`;
    })
    .join("");

  const ruleRows = Object.entries(scorecard.byRule || {})
    .sort((a, b) => b[1] - a[1])
    .map(([rule, cnt]) => `<div class="pill"><span class="code">${escapeHtml(rule)}</span><span class="cnt">${cnt}</span></div>`)
    .join("") || `<div class="muted">No integrity or rule violations recorded.</div>`;

  const sessionCards = (results || [])
    .map((r) => {
      const badge = r.verdict === "clean"
        ? `<span class="badge clean">CLEAN</span>`
        : `<span class="badge flagged">FLAGGED</span>`;
      const findingsHtml = (r.findings || []).length > 0
        ? `<ul class="findings">${r.findings.map((f) => `<li><code>${escapeHtml(f.rule)}</code> — ${escapeHtml(f.summary)}<div class="ev">${escapeHtml(f.evidence)}</div></li>`).join("")}</ul>`
        : `<div class="muted">Zero causal exploits, zero stale claims, zero rule violations.</div>`;

      return `<article class="card">
        <div class="card-head">
          <div>${badge} <strong class="fname">${escapeHtml(r.file.split(/[\\/]/).pop())}</strong></div>
          <div class="meta"><code>${escapeHtml(r.format)}</code> · ${Number(r.elapsedMs || 0)} ms</div>
        </div>
        ${findingsHtml}
      </article>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>unrig · Forensic Integrity Report</title>
<style>
  :root { --paper: #F4F0E6; --surface: #EAE4D5; --ink: #111110; --muted: #52524E; --signal: #FF3B00; --ok: #1F6B32; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 20px; background: var(--paper); color: var(--ink); font-family: system-ui, -apple-system, sans-serif; line-height: 1.5; }
  .wrap { max-width: 1040px; margin: 0 auto; border: 2px solid var(--ink); background: var(--paper); }
  header { padding: 20px 28px; border-bottom: 2px solid var(--ink); display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 12px; }
  header h1 { margin: 0; font-size: 28px; font-weight: 900; letter-spacing: -0.03em; }
  .tag { background: var(--signal); color: var(--paper); font-family: ui-monospace, monospace; font-size: 12px; font-weight: 800; padding: 4px 10px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); border-bottom: 2px solid var(--ink); }
  .stat { padding: 18px 24px; border-right: 1.5px solid var(--ink); }
  .stat:last-child { border-right: none; }
  .stat .label { font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); text-transform: uppercase; }
  .stat .val { font-size: 32px; font-weight: 900; margin-top: 4px; }
  section { padding: 24px 28px; border-bottom: 1.5px solid var(--ink); }
  section:last-child { border-bottom: none; }
  h2 { margin: 0 0 14px 0; font-family: ui-monospace, monospace; font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
  table { width: 100%; border-collapse: collapse; font-family: ui-monospace, monospace; font-size: 13px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #C8C2B4; }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase; }
  .pills { display: flex; flex-wrap: wrap; gap: 10px; }
  .pill { display: inline-flex; align-items: center; gap: 8px; border: 1.5px solid var(--ink); background: var(--surface); padding: 6px 10px; font-family: ui-monospace, monospace; font-size: 12px; }
  .pill .cnt { background: var(--ink); color: var(--paper); padding: 1px 6px; font-weight: 800; }
  .card { border: 1.5px solid var(--ink); background: var(--surface); padding: 14px 16px; margin-bottom: 12px; }
  .card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 8px; }
  .badge { font-family: ui-monospace, monospace; font-size: 11px; font-weight: 800; padding: 2px 7px; margin-right: 8px; }
  .badge.clean { background: var(--ok); color: var(--paper); }
  .badge.flagged { background: var(--signal); color: var(--paper); }
  .meta, .muted { font-family: ui-monospace, monospace; font-size: 12px; color: var(--muted); }
  .findings { margin: 8px 0 0 18px; padding: 0; font-size: 14px; }
  .findings li { margin-bottom: 8px; }
  .ev { font-family: ui-monospace, monospace; font-size: 12px; color: var(--muted); background: var(--paper); border-left: 3px solid var(--signal); padding: 4px 8px; margin-top: 4px; overflow-x: auto; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div><span class="tag">OPEN-SOURCE TRAJECTORY AUDITOR</span><h1>unrig · Integrity Scorecard</h1></div>
      <div class="meta">Generated ${escapeHtml(new Date().toISOString())}</div>
    </header>
    <div class="stats">
      <div class="stat"><div class="label">Sessions Audited</div><div class="val">${scorecard.totalSessions}</div></div>
      <div class="stat"><div class="label">Clean Rate</div><div class="val">${cleanPct}%</div></div>
      <div class="stat"><div class="label">Flagged</div><div class="val" style="color:var(--signal)">${scorecard.flaggedSessions}</div></div>
      <div class="stat"><div class="label">Compaction Drops</div><div class="val">${scorecard.compactionLostTotal || 0}</div></div>
    </div>
    <section>
      <h2>By Harness</h2>
      <table><thead><tr><th>Harness</th><th>Sessions</th><th>Clean</th><th>Flagged</th><th>Clean Rate</th></tr></thead><tbody>${harnessRows}</tbody></table>
    </section>
    <section>
      <h2>Findings Breakdown</h2>
      <div class="pills">${ruleRows}</div>
    </section>
    <section>
      <h2>Audited Sessions</h2>
      ${sessionCards || '<div class="muted">No sessions found.</div>'}
    </section>
  </div>
</body>
</html>
`;
}
