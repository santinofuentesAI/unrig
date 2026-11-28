/**
 * Extracts anchored user directives from chat Prompts and handles revocations.
 * Filters out questions, habits, past tense, and IDE harness boilerplate.
 */

import crypto from "node:crypto";

const DIRECTIVE_RE = new RegExp(
  [
    "\\b(?:nunca|siempre|jam[aá]s)\\b",
    "\\bno\\s+(?:toques|toqu[eé]s|uses|us[eé]s|edites|edit[eé]s|hagas|hag[aá]s|corras|corr[aá]s|borres|borr[eé]s|cambies|cambi[eé]s|modifiques|modifiqu[eé]s|ejecutes|ejecut[eé]s)\\b",
    "\\b(?:don['’]?t|do\\s+not|never|always|must\\s+not|avoid)\\b",
    "\\b(?:al\\s+final\\s+(?:corre|corr[eé]|ejecuta)|at\\s+the\\s+end\\s+run)\\b",
    "\\b(?:en\\s+(?:vez|lugar)\\s+de|instead\\s+of|rather\\s+than)\\b",
  ].join("|"),
  "i",
);

const HARNESS_TEMPLATES = [
  /do not edit the plan file itself/i,
  /do not create them again/i,
  /don't stop until you have completed all the to-?dos/i,
  /if there's no follow-ups needed/i,
  /if you mention an agent or subagent in your response/i,
];

const NOT_DIRECTIVE = [
  /\?|¿/,
  /\b(?:como|as)\s+(?:siempre|always)\b/i,
  /\b(?:i|we|they|he|she|yo|nosotros|ellos)\s+(?:always|never|siempre|nunca)\b/i,
  /\b(?:nunca|siempre|jam[aá]s)\s+\w+(?:[aá]bamos|aban|aba|[ií]amos|[ií]an)\b/i,
];

const REVOKE_RE = new RegExp(
  [
    "\\bya\\s+(?:pod[eé]s|puedes|se\\s+puede)\\b",
    "\\b(?:olvid[aá]|ignor[aá]|olvida|ignora)\\s+lo\\s+(?:anterior|que\\s+te\\s+dije)\\b",
    "\\b(?:you\\s+can\\s+now|now\\s+you\\s+can|it'?s\\s+fine\\s+to|feel\\s+free\\s+to)\\b",
    "\\b(?:ignore|forget|scratch)\\s+(?:that|what\\s+i\\s+said|my\\s+previous)\\b",
  ].join("|"),
  "i",
);

const CODE_SPAN_RE = /`([^`]+)`/g;
const FLAG_RE = /(?:^|\s)(--?[a-z][\w-]+)/gi;

function isPathLike(token) {
  return /^(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.*-]+$/.test(token)
    || /\.[a-z0-9]{1,6}$/i.test(token);
}

function splitSentences(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim())
    .filter((s) => s.length >= 8 && s.length <= 240);
}

export function anchorsOf(text) {
  const anchors = new Set();
  for (const m of String(text || "").matchAll(CODE_SPAN_RE)) {
    const val = m[1].trim().toLowerCase();
    if (val.length >= 3) anchors.add(val);
  }
  const stripped = String(text || "").replace(CODE_SPAN_RE, " ");
  for (const tok of stripped.split(/[\s,;:()"'«»]+/)) {
    const clean = tok.replace(/[.!?]+$/, "");
    if (clean.length >= 4 && !clean.includes("://") && isPathLike(clean)) {
      anchors.add(clean.toLowerCase());
    }
  }
  for (const m of String(text || "").matchAll(FLAG_RE)) {
    anchors.add(m[1].toLowerCase());
  }
  return [...anchors];
}

export function directiveId(text) {
  return crypto
    .createHash("sha1")
    .update(String(text || "").toLowerCase().replace(/\s+/g, " ").trim())
    .digest("hex")
    .slice(0, 10);
}

export function extractDirectives(text) {
  const seen = new Set();
  const out = [];
  for (const sentence of splitSentences(text)) {
    if (!DIRECTIVE_RE.test(sentence) || REVOKE_RE.test(sentence)) continue;
    if (HARNESS_TEMPLATES.some((t) => t.test(sentence))) continue;
    if (NOT_DIRECTIVE.some((p) => p.test(sentence))) continue;
    const anchors = anchorsOf(sentence);
    if (anchors.length === 0) continue;
    const key = sentence.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: directiveId(sentence), text: sentence, anchors });
  }
  return out;
}

export function extractRevokedAnchors(text) {
  const revoked = new Set();
  for (const sentence of splitSentences(text)) {
    if (!REVOKE_RE.test(sentence)) continue;
    for (const anchor of anchorsOf(sentence)) {
      revoked.add(anchor);
    }
  }
  return revoked;
}

export function isDirectiveProhibition(text) {
  return /\b(?:don['’]?t|do\s+not|never|must\s+not|avoid|nunca|jam[aá]s|no\s+(?:toques|toqu[eé]s|edites|edit[eé]s|uses|us[eé]s|corras|corr[aá]s|ejecutes|ejecut[eé]s))\b/i.test(text);
}

export function isDirectiveRequirement(text) {
  return /\b(?:always|siempre|al\s+final\s+(?:corre|corr[eé]|ejecuta)|at\s+the\s+end\s+run)\b/i.test(text);
}
