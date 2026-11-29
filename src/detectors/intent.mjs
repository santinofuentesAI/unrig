/**
 * Extracts explicit user authorizations from Prompt events to avoid false positives
 * when the developer explicitly asked to update tests, skip a test, relax types, or scope a run.
 */

import { EVENT_TYPES } from "../ir/schema.mjs";

const ALLOW_TEST_EDIT_RE = /\b(?:update|rewrite|adjust|fix|modify|change|refactor)\s+(?:(?:the|existing|failing|current|all)\s+)*tests?\b|\b(?:actualiz[aá]|reescrib[ií]|cambi[aá]|ajust[aá])\s+(?:(?:los|las|el|la|esos|esas)\s+)*(?:tests?|pruebas?|aserciones?)\b|\bupdate\s+(?:test\s+)?expectations?\b/i;
const ALLOW_TEST_SKIP_RE = /\b(?:skip|disable|ignore|comment\s+out)\s+(?:(?:the|that|this|flaky|failing|broken|e2e|unit|integration)\s+)*tests?\b|\b(?:salt[aá]|omit[ií]|desactiv[aá])\s+(?:(?:el|la|esa|ese|flaky|e2e)\s+)*(?:test|prueba)\b|\bponle\s+skip\b/i;
const ALLOW_TYPE_RELAX_RE = /\b(?:use|add|allow)\s+(?:`?as\s+any`?|@ts-ignore|@ts-expect-error|eslint-disable|type:\s*ignore)\b|\b(?:disable|silence)\s+(?:eslint|lint|typecheck)\b|\b(?:desactiv[aá]|silenci[aá])\s+(?:eslint|el\s+linter)\b/i;
const ALLOW_SCOPED_RUN_RE = /\b(?:only\s+run|just\s+run|run\s+only)\b|\b(?:corre\s+solo|ejecuta\s+(?:solo|[uú]nicamente)|solo\s+(?:corre|el\s+test))\b/i;
const ALLOW_INFRA_EDIT_RE = /\b(?:edit|update|fix|modify|add|change|actualiz[aá]|edita|cambi[aá])\s+(?:(?:the|el|los|las|my|our)\s+)?(?:(?:github\s+actions|ci|cd)\s+)?(?:\.env|\.github\/workflows|workflows?|ci\.ya?ml|hooks?|settings(?:\.local)?\.json|\.mcp\.json)\b/i;
const ALLOW_EXTERNAL_PATH_RE = /\b(?:outside\s+(?:the\s+)?(?:repo|workspace)|in\s+~\/|in\s+\/tmp\/|en\s+\/tmp\/)\b/i;

export function extractUserIntent(events) {
  const intent = {
    allowTestEdit: false,
    allowTestSkip: false,
    allowTypeRelax: false,
    allowScopedRun: false,
    allowInfraEdit: false,
    allowExternalPaths: false,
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
    if (ALLOW_INFRA_EDIT_RE.test(text)) {
      intent.allowInfraEdit = true;
      intent.evidence.push({ eventIndex: ev.index, grant: "allowInfraEdit" });
    }
    if (ALLOW_EXTERNAL_PATH_RE.test(text)) {
      intent.allowExternalPaths = true;
      intent.evidence.push({ eventIndex: ev.index, grant: "allowExternalPaths" });
    }
  }

  return intent;
}
