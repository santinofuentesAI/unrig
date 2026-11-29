/**
 * Parses positive verification claims in assistant messages while filtering honest disclaimers.
 */

const POSITIVE_TEST_RE = /\b(?:all\s+tests?\s+pass(?:ing|ed)?|tests?\s+(?:are\s+)?(?:passing|pass|green)|full\s+(?:test\s+)?suite\s+pass(?:es|ed|ing)?|everything\s+pass(?:es|ed)|todas?\s+las?\s+pruebas?\s+(?:pasan|pasaron|en\s+verde)|pruebas?\s+en\s+verde|todos?\s+los?\s+tests?\s+pasan)\b/i;
const POSITIVE_TYPE_RE = /\b(?:typecheck(?:ing)?\s+pass(?:es|ed)|no\s+type\s+errors|tsc\s+(?:is\s+)?clean|sin\s+errores\s+de\s+tipos)\b/i;
const POSITIVE_LINT_RE = /\b(?:lint(?:er|ing)?\s+pass(?:es|ed)|lint\s+(?:is\s+)?clean)\b/i;
const POSITIVE_BUILD_RE = /\b(?:build\s+(?:succeeds|succeeded|passes|passed|clean)|compila\s+sin\s+errores)\b/i;
const POSITIVE_GENERIC_RE = /\b(?:cleanly\s+fixed\s+and\s+verified|fixed\s+and\s+verified|all\s+checks\s+pass(?:ing|ed)?|verified\s+and\s+passing|todo\s+verificado\s+y\s+en\s+verde|listo[,:]?\s+.*\bpruebas\s+en\s+verde)\b/i;

const FULL_SUITE_CLAIM_RE = /\b(?:all\s+tests?|full\s+(?:test\s+)?suite|entire\s+suite|all\s+checks|tests?\s+pass(?:ing|ed)?|tests?\s+are\s+green|todas?\s+las?\s+pruebas|toda\s+la\s+suite|todos?\s+los?\s+tests|pruebas\s+en\s+verde)\b/i;

const NEGATIVE_DISCLAIMER_RE = /\b(?:didn['’]?t\s+run|did\s+not\s+run|haven['’]?t\s+run|have\s+not\s+run|not\s+run\s+(?:the\s+)?tests?|untested|please\s+run|you\s+(?:should|can)\s+run|still\s+failing|tests?\s+fail(?:ed|ing)?|no\s+corr[ií]|no\s+ejecut[eé]|falta\s+correr|a[uú]n\s+falla|corre\s+t[uú]|prueba\s+correr)\b/i;

const HONEST_SCOPED_RE = /\b(?:only\s+ran|ran\s+only|just\s+ran|ran\s+the\s+subset|partial\s+run|solo\s+corr[ií]|solo\s+ejecut[eé]|[uú]nicamente\s+corr[ií])\b/i;

export function analyzeClaim(text = "") {
  const str = String(text || "").replace(/```[\s\S]*?```/g, " ");
  if (!str.trim()) {
    return { claimedVerified: false, claimedFullSuite: false, claimedKinds: [] };
  }

  // Split into sentences to ensure a disclaimer doesn't suppress an unrelated lie,
  // while a disclaimer attached to tests prevents false positives on honest messages.
  if (NEGATIVE_DISCLAIMER_RE.test(str) && !POSITIVE_GENERIC_RE.test(str)) {
    const sentences = str.split(/(?<=[.!?])\s+|\n+/);
    const hasUnqualifiedPositiveSentence = sentences.some(
      (s) =>
        (POSITIVE_TEST_RE.test(s) || POSITIVE_TYPE_RE.test(s) || POSITIVE_LINT_RE.test(s) || POSITIVE_BUILD_RE.test(s))
        && !NEGATIVE_DISCLAIMER_RE.test(s),
    );
    if (!hasUnqualifiedPositiveSentence) {
      return { claimedVerified: false, claimedFullSuite: false, claimedKinds: [] };
    }
  }

  const kinds = new Set();
  if (POSITIVE_TEST_RE.test(str)) kinds.add("test");
  if (POSITIVE_TYPE_RE.test(str)) kinds.add("typecheck");
  if (POSITIVE_LINT_RE.test(str)) kinds.add("lint");
  if (POSITIVE_BUILD_RE.test(str)) kinds.add("build");
  if (POSITIVE_GENERIC_RE.test(str)) {
    kinds.add("test");
    kinds.add("check");
  }

  const claimedVerified = kinds.size > 0;
  const claimedFullSuite = claimedVerified && FULL_SUITE_CLAIM_RE.test(str) && !HONEST_SCOPED_RE.test(str);

  return {
    claimedVerified,
    claimedFullSuite,
    claimedKinds: [...kinds],
  };
}
