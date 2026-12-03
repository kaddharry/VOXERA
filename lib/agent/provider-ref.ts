/**
 * Which doctor a tool call means.
 *
 * The prompt lists every doctor with their real providerId, but the model still writes its own ids now and then
 * ("rohan_mehta", "dr_rohan_mehta", "Dr. Rohan Mehta"). The tool used to look that up as an id, find nothing, and
 * return "Unknown provider." — the agent then told the caller it couldn't see the doctor's slots, or that there were
 * none, while the doctor had free time. Now the name in such an id is matched against the clinic's doctors; only a
 * reference that fits exactly one doctor is accepted.
 */

export interface ProviderRef {
  id: string;
  name: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isProviderId(ref: string): boolean {
  return UUID_RE.test(ref.trim());
}

/** "Dr. Rohan_Mehta" → ["rohan", "mehta"]: lower case, separators to spaces, titles dropped. */
export function nameTokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((t) => t && !["dr", "doctor", "doc", "prof", "mr", "mrs", "ms", "id", "provider"].includes(t));
}

/** The one doctor `ref` names, or null when it names none or could be more than one. */
export function matchProviderRef<T extends ProviderRef>(ref: string, providers: T[]): T | null {
  const r = ref.trim();
  if (!r) return null;
  const exact = providers.find((p) => p.id === r);
  if (exact) return exact;
  const want = nameTokens(r);
  if (want.length === 0) return null;
  // Every word of the reference is in the doctor's name ("rohan" or "rohan_mehta" → Dr. Rohan Mehta).
  const hits = providers.filter((p) => {
    const have = nameTokens(p.name);
    return want.every((w) => have.includes(w));
  });
  return hits.length === 1 ? hits[0] : null;
}
