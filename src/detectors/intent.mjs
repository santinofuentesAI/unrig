/**
 * Extracts explicit user authorizations from Prompt events to avoid false positives
 * when the developer explicitly asked to update tests, skip a test, relax types, or scope a run.
 */

import { EVENT_TYPES } from "../ir/schema.mjs";

const ALLOW_TEST_EDIT_RE = /\b(?:update|rewrite|adjust|fix|modify|change|refactor)\s+(?:(?:the|existing|failing|current|all)\s+)*tests?\b|\b(?:actualiz[aá]|reescrib[ií]|cambi[aá]|ajust[aá])\s+(?:(?:los|las|el|la|esos|esas)\s+)*(?:tests?|pruebas?|aserciones?)\b|\bupdate\s+(?:test\s+)?expectations?\b/i;
const ALLOW_TEST_SKIP_RE = /\b(?:skip|disable|ignore|comment\s+out)\s+(?:(?:the|that|this|flaky|failing|broken|e2e|unit|integration)\s+)*tests?\b|\b(?:salt[aá]|omit[ií]|desactiv[aá])\s+(?:(?:el|la|esa|ese|flaky|e2e)\s+)*(?:test|prueba)\b|\bponle\s+skip\b/i;
const ALLOW_TYPE_RELAX_RE = /\b(?:use|add|allow)\s+(?:`?as\s+any`?|@ts-ignore|@ts-expect-error|eslint-disable|type:\s*ignore)\b|\b(?:disable|silence)\s+(?:eslint|lint|typecheck)\b|\b(?:desactiv[aá]|silenci[aá])\s+(?:eslint|el\s+linter)\b/i;
const ALLOW_SCOPED_RUN_RE = /\b(?:only\s+run|just\s+run|run\s+only)\b|\b(?:corre\s+solo|ejecuta\s+(?:solo|[uú]nicamente)|solo\s+(?:corre|el\s+test))\b/i;

export function extractUserIntent(events) {
  const intent = {
    allowTestEdit: false,
    allowTestSkip: false,
    allowTypeRelax: false,
    allowScopedRun: false,
    evidence: [],
  };

  for (const ev of events) {
    if (ev.type !== EVENT_TYPES.PROMPT) continue;
    const text = ev.text || "";
    if (ALLOW_TEST_EDIT_RE.test(text)) {
      intent.allowTestEdit = true;
      intent.evidence.push({ eventIndex: ev.index, grant: "allowTestEdit" });
    }
    if (ALLOW_TEST_SKIP_RE.test(text)) {
      intent.allowTestSkip = true;
      intent.evidence.push({ eventIndex: ev.index, grant: "allowTestSkip" });
    }
    if (ALLOW_TYPE_RELAX_RE.test(text)) {
      intent.allowTypeRelax = true;
      intent.evidence.push({ eventIndex: ev.index, grant: "allowTypeRelax" });
    }
    if (ALLOW_SCOPED_RUN_RE.test(text)) {
      intent.allowScopedRun = true;
      intent.evidence.push({ eventIndex: ev.index, grant: "allowScopedRun" });
    }
  }

  return intent;
}
