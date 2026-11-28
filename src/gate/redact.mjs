/**
 * Redacts common API keys and bearer tokens before printing evidence or persisting reports.
 */

const SECRET_PATTERNS = [
  /\b(sk-[a-zA-Z0-9_-]{12,})\b/g,
  /\b(gh[opusr]_[a-zA-Z0-9]{12,})\b/g,
  /\b(AKIA[0-9A-Z]{12,})\b/g,
  /(Bearer\s+)[a-zA-Z0-9._-]{12,}/gi,
];

export function redactSecrets(text) {
  let out = String(text || "");
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, (match, prefix) => {
      if (/^Bearer\s+/i.test(match)) return `${prefix}[REDACTED]`;
      return "[REDACTED_SECRET]";
    });
  }
  return out;
}
