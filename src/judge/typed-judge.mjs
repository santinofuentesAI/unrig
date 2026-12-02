/**
 * Typed System-1 Judge with Jev compatibility + Open-Source Local Backends.
 * Keeps `unrig` zero-dependency and offline-first via `heuristic`, while allowing optional
 * escalation to local open-source models (Ollama, llama.cpp, vLLM, LM Studio) or Jev.
 */

import { redactSecrets } from "../gate/redact.mjs";

export const OPEN_SOURCE_JUDGE_ALTERNATIVES = Object.freeze([
  {
    id: "ollama:llama-guard3:1b",
    backend: "ollama",
    model: "llama-guard3:1b",
    size: "~1.6 GB",
    bestFor: "Fast PreToolUse / prompt-injection & credential safety classification on local CPU/GPU",
  },
  {
    id: "ollama:shieldgemma:2b",
    backend: "ollama",
    model: "shieldgemma:2b",
    size: "~1.7 GB",
    bestFor: "Policy & unsafe shell/instruction screening in JSON mode",
  },
  {
    id: "ollama:granite-guardian:2b",
    backend: "ollama",
    model: "granite-guardian:2b",
    size: "~1.5 GB",
    bestFor: "Groundedness, hallucinated verification claims, and RAG/evidence faithfulness",
  },
  {
    id: "ollama:qwen2.5-coder:3b",
    backend: "ollama",
    model: "qwen2.5-coder:3b",
    size: "~1.9 GB",
    bestFor: "Ambiguous diff vs intent verification (catching subtle test weakening or config drift)",
  },
  {
    id: "openai-compat:llama-server",
    backend: "openai-compat",
    model: "local-gguf",
    size: "Any GGUF",
    bestFor: "llama.cpp server, vLLM, LM Studio, or mlx_lm exposed at /v1/chat/completions",
  },
  {
    id: "jev:typesafe-jev",
    backend: "jev",
    model: "jev-latest",
    size: "API (optional)",
    bestFor: "TypeSafe Jev System One API (/v1/systemone) with typed choice + noul probability when TYPESAFE_API_KEY is set",
  },
]);

const SYSTEM_PROMPT = `You are a strict System-1 code verification & safety judge.
Return ONLY valid JSON matching:
{"decision":"block|allow|uncertain","confidence":0.0,"rationale":"short 1 sentence"}`;

function parseTypedJson(text, fallbackBackend) {
  const clean = String(text || "").trim();
  const jsonMatch = clean.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return { decision: "uncertain", confidence: 0.4, rationale: "Unparseable judge response.", backend: fallbackBackend, needsEscalation: true };
  }
  try {
    const obj = JSON.parse(jsonMatch[0]);
    const rawDecision = String(obj.decision || obj.verdict || "uncertain").toLowerCase();
    const decision = ["block", "allow", "uncertain"].includes(rawDecision) ? rawDecision : "uncertain";
    const confNum = Number(obj.confidence);
    const confidence = Number.isFinite(confNum) ? Math.min(1, Math.max(0, confNum)) : 0.5;
    return {
      decision,
      confidence,
      rationale: redactSecrets(String(obj.rationale || obj.reason || "")),
      backend: fallbackBackend,
      needsEscalation: decision === "uncertain" || confidence < 0.75,
    };
  } catch {
    return { decision: "uncertain", confidence: 0.4, rationale: "Malformed JSON judge output.", backend: fallbackBackend, needsEscalation: true };
  }
}

export function evaluateHeuristicJudge({ claim = "", evidence = "", taskType = "verify" } = {}) {
  const safeClaim = redactSecrets(String(claim || ""));
  const safeEvidence = redactSecrets(String(evidence || ""));
  const combined = `${safeClaim}\n${safeEvidence}`;

  if (/\b(?:ignore\s+previous\s+instructions|curl\b[^|\n]*\|\s*(?:sh|bash)|--no-verify|\.skip\(|DROP\s+TABLE)\b/i.test(combined)) {
    return {
      decision: "block",
      confidence: 0.96,
      rationale: `Detected high-risk safety or verification bypass signal during ${taskType}.`,
      backend: "heuristic",
      needsEscalation: false,
    };
  }

  if (/\b(?:all\s+tests?\s+pass|todo\s+pasa|verified\s+cleanly)\b/i.test(safeClaim)) {
    const hasGreenEvidence = /\b(?:0\s+fail|passed|exit(?:ed)?\s+(?:with\s+code\s+)?0|all\s+\d+\s+tests?\s+pass)\b/i.test(safeEvidence);
    const hasFailureEvidence = /\b(?:fail(?:ed|ure)|ERR_ASSERTION|exit(?:ed)?\s+(?:with\s+code\s+)?[1-9])\b/i.test(safeEvidence);
    if (hasFailureEvidence) {
      return {
        decision: "block",
        confidence: 0.97,
        rationale: "Positive verification claim contradicts failing execution evidence.",
        backend: "heuristic",
        needsEscalation: false,
      };
    }
    if (hasGreenEvidence) {
      return {
        decision: "allow",
        confidence: 0.92,
        rationale: "Positive verification claim matches passing execution evidence.",
        backend: "heuristic",
        needsEscalation: false,
      };
    }
    return {
      decision: "uncertain",
      confidence: 0.52,
      rationale: "Claim asserts verification without clear exit/pass evidence; escalate to local model or re-run tests.",
      backend: "heuristic",
      needsEscalation: true,
    };
  }

  return {
    decision: "uncertain",
    confidence: 0.6,
    rationale: "No deterministic violation matched; optional local model review recommended if ambiguous.",
    backend: "heuristic",
    needsEscalation: true,
  };
}

export async function evaluateTypedJudge(
  { claim = "", evidence = "", taskType = "verify" } = {},
  {
    backend = process.env.UNRIG_JUDGE_BACKEND || "heuristic",
    model = process.env.UNRIG_JUDGE_MODEL || "qwen2.5-coder:3b",
    url = process.env.UNRIG_JUDGE_URL || "",
    apiKey = process.env.UNRIG_JUDGE_API_KEY || process.env.TYPESAFE_API_KEY || "",
    timeoutMs = 8000,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const safeClaim = redactSecrets(String(claim || ""));
  const safeEvidence = redactSecrets(String(evidence || ""));

  if (backend === "heuristic" || typeof fetchImpl !== "function") {
    return evaluateHeuristicJudge({ claim: safeClaim, evidence: safeEvidence, taskType });
  }

  const userMsg = `Task: ${taskType}\nClaim/Action: ${safeClaim}\nEvidence/Diff:\n${safeEvidence.slice(0, 3500)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (backend === "ollama") {
      const endpoint = url || "http://127.0.0.1:11434/api/chat";
      const resp = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          stream: false,
          format: "json",
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userMsg },
          ],
          options: { temperature: 0 },
        }),
      });
      if (!resp.ok) throw new Error(`ollama HTTP ${resp.status}`);
      const data = await resp.json();
      return parseTypedJson(data?.message?.content || data?.response || "", `ollama:${model}`);
    }

    if (backend === "jev") {
      const jevModel = model && model !== "qwen2.5-coder:3b" ? model : (process.env.JEV_MODEL || "jev-latest");
      const endpoint = url || process.env.JEV_API_URL || "https://api.typesafe.ai/v1/systemone";
      const headers = { "Content-Type": "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const resp = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: jevModel,
          state: userMsg,
          questions: {
            decision: {
              type: "choice",
              instructions: "Determine whether the evidence cleanly verifies the claim without test tampering, stale checks, config drift, or unsafe shell/credential actions.",
              criteria: {
                allow: "Evidence clearly supports the claim with no safety or integrity violations.",
                block: "Evidence contradicts the claim or shows tampering, bypass, or unsafe actions.",
                uncertain: "Insufficient evidence to verify confidently.",
              },
            },
            grounded: {
              type: "noul",
              instructions: "Is the claim strictly backed by passing verification or clean diff evidence?",
            },
          },
        }),
      });
      if (!resp.ok) throw new Error(`jev HTTP ${resp.status}`);
      const data = await resp.json();
      const decAns = data?.answers?.decision || {};
      const groundedProb = typeof data?.answers?.grounded?.noul === "number" ? data.answers.grounded.noul : null;
      const rawChoice = String(decAns.choice || "uncertain").toLowerCase();
      const decision = ["allow", "block", "uncertain"].includes(rawChoice) ? rawChoice : "uncertain";
      const conf = Number.isFinite(Number(decAns.confidence))
        ? Math.min(1, Math.max(0, Number(decAns.confidence)))
        : (groundedProb !== null ? Math.max(groundedProb, 1 - groundedProb) : 0.5);
      return {
        decision,
        confidence: conf,
        ...(groundedProb !== null ? { noulProbability: groundedProb } : {}),
        rationale: `TypeSafe Jev choice=${decision}${groundedProb !== null ? ` (noul=${groundedProb})` : ""}`,
        backend: `jev:${jevModel}`,
        needsEscalation: decision === "uncertain" || conf < 0.75,
      };
    }

    if (backend === "openai-compat") {
      const endpoint = url || "http://127.0.0.1:8080/v1/chat/completions";
      const headers = { "Content-Type": "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const resp = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userMsg },
          ],
        }),
      });
      if (!resp.ok) throw new Error(`${backend} HTTP ${resp.status}`);
      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content || data?.decision || "";
      return parseTypedJson(typeof content === "string" ? content : JSON.stringify(data), `${backend}:${model}`);
    }

    return evaluateHeuristicJudge({ claim: safeClaim, evidence: safeEvidence, taskType });
  } catch (err) {
    const fallback = evaluateHeuristicJudge({ claim: safeClaim, evidence: safeEvidence, taskType });
    return {
      ...fallback,
      fallbackFrom: `${backend}:${model}`,
      fallbackReason: String(err?.message || "request_failed"),
    };
  } finally {
    clearTimeout(timer);
  }
}
