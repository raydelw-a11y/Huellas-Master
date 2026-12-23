/**
 * Does this answer of Google say that the KEY itself is no longer accepted (cancelled, expired, blocked, never valid)?
 * Such a key is set aside and the next one takes over: unlike a quota answer, waiting does not bring it back.
 * (12/22/2026 — the keys get changed and the old ones cancelled; the voice must not stop on the first cancelled one.)
 */
export function isRejectedGeminiKeyError(message: unknown): boolean {
  const msg = String(message ?? '');
  if (!msg) return false;
  // (a quota answer can name the key too — «quota exceeded for … api_key:…» is a limit, not a rejected key)
  if (/quota|rate.?limit|RESOURCE_EXHAUSTED|per\s+minute|per_day|RequestsPerDay|spend(?:ing)?\s+cap/i.test(msg)) return false;
  return /API[_ ]?KEY[_ ]?INVALID|API key not valid|API key expired|API key not found|API_KEY_SERVICE_BLOCKED|reported as leaked|has been suspended/i.test(
    msg
  );
}
